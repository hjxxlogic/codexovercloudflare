#include "coc/access.hpp"
#include "coc/approvals.hpp"
#include "coc/build.hpp"
#include "coc/credit.hpp"
#include "coc/cw_sessions.hpp"
#include "coc/delivery.hpp"
#include "coc/diagnostics.hpp"
#include "coc/endpoint.hpp"
#include "coc/external.hpp"
#include "coc/files.hpp"
#include "coc/ide.hpp"
#ifdef __linux__
#include "coc/ide_assets.hpp"
#endif
#include "coc/login.hpp"
#include "coc/projects.hpp"
#include "coc/proxy.hpp"
#include "coc/python.hpp"
#include "coc/recovery.hpp"
#include "coc/remote_config.hpp"
#include "coc/startup_repair.hpp"
#include "coc/store.hpp"
#include "coc/terminal.hpp"
#include "coc/thread_catalog.hpp"
#include "coc/thread_management.hpp"
#include "coc/update.hpp"
#include <atomic>
#include <boost/asio/thread_pool.hpp>
#include <csignal>
#include <iostream>
#include <map>
#include <openssl/sha.h>
#include <set>
#include <thread>
namespace coc {
struct Approval {
  Json rpc;
  int64_t time;
  bool submitted = false, unsupported = false;
  std::string version = uuid();
  bool auto_attempted = false;
  std::shared_ptr<void> reservation{};
};
struct QueuedCommand {
  Json frame;
  std::shared_ptr<void> reservation;
};
struct Runtime {
  std::string runtime_id = uuid();
  std::shared_ptr<CodexProcess> process;
  std::shared_ptr<ExternalThread> reader;
  std::shared_ptr<ExternalApprovals> external_approvals;
  std::string observer_error;
  int64_t epoch = 0, detached = now(), pending_epoch = 0, pending_expires = 0;
  int64_t published_revision = 0, source_cursor = 0;
  bool submitted = false, busy = false, queue_dispatching = false;
  bool fresh_empty_web = false;
  std::shared_ptr<RuntimeResources> resources = std::make_shared<RuntimeResources>();
  std::map<std::string, Approval> approvals;
  std::map<std::string, std::string> requests;
  std::deque<QueuedCommand> commands;
  std::map<std::string, Json> deliveries, result_routes;
  Json immediate_delivery, interrupt_target, restart_task;
  std::string cli_delivery_stream;
  bool rpc_delivery = false;
  int64_t rpc_sent = 0, rpc_credit = 0, rpc_byte_credit = 0;
};
class Agent {
  // The business executor owns runtimes and the journal; a bounded file worker
  // owns project files. The relay executor never waits for disk.
  asio::io_context io_;
  asio::io_context &relay_io_;
  asio::executor_work_guard<asio::io_context::executor_type> relay_work_;
  std::thread worker_;
  std::atomic<size_t> inbound_{0}, outbound_{0};
  Json config_;
  std::filesystem::path config_file_;
  RemoteConfiguration remote_config_;
  asio::steady_timer remote_restart_timer_;
  std::atomic<bool> remote_restart_{false};
  AgentUpdater &updater_;
  std::atomic<bool> update_restart_{false};
  Store store_;
  std::unique_ptr<EndpointService> endpoint_;
  Projects projects_;
  std::unique_ptr<ProjectControl> project_control_;
  Store file_store_;
  WorkspaceFiles files_;
  Terminals terminals_;
  asio::thread_pool file_pool_{1};
  asio::thread_pool approval_pool_{1};
  bool approval_check_pending_ = false, approval_check_failed_ = false,
       approval_check_again_ = false;
  std::set<std::string> notified_requests_;
  std::map<std::string, std::string> python_projects_;
  size_t file_requests_ = 0, file_bytes_ = 0;
  bool file_cleanup_pending_ = false;
  Json buffered_events_ = Json::array();
  size_t buffered_bytes_ = 0;
  size_t event_batches_ = 0, event_count_ = 0;
  int64_t event_batch_max_us_ = 0;
  std::map<std::string, std::shared_ptr<Runtime>> runtimes_;
  std::map<std::string, Json> history_routes_;
  std::shared_ptr<Socket> socket_;
  asio::steady_timer retry_, maintenance_, event_timer_, history_retry_;
  asio::signal_set signals_;
  std::atomic<bool> stopped_{false};
  std::atomic<bool> exit_requested_{false};
  std::shared_ptr<IdeConnection> ide_;
  bool ide_start_pending_ = false;
#ifdef __linux__
  asio::thread_pool ide_setup_pool_{1};
  bool ide_installing_ = false;
  std::string ide_error_;
#endif
  bool listing_threads_ = false, negotiated_ = false, managing_thread_ = false;
  std::set<std::string> archive_loading_;
  size_t history_readers_ = 0;
  bool queue_recovery_web_ = false;
  std::string last_source_runtime_;
  int64_t source_bytes_saved_ = 0;
  uint64_t history_prepared_ = 0, history_prepare_skipped_ = 0;

public:
  Agent(asio::io_context &io, Json c, std::filesystem::path config_file, AgentUpdater &updater)
      : relay_io_(io), relay_work_(asio::make_work_guard(io)), config_(std::move(c)),
        config_file_(std::move(config_file)), remote_config_(config_file_, true),
        remote_restart_timer_(io_), updater_(updater),
        store_(config_["dataDir"], true, "", config_.at("historyStorage")), projects_(config_),
        file_store_(config_["dataDir"], false), files_(file_store_), terminals_(io_, config_),
        retry_(io_), maintenance_(io_), event_timer_(io_), history_retry_(io_),
        signals_(io_, SIGINT, SIGTERM) {}
  bool remote_restart() const { return remote_restart_; }
  bool update_restart() const { return update_restart_; }
  bool exit_requested() const { return exit_requested_; }
  ~Agent() {
    if (worker_.joinable()) {
      asio::post(io_, [this] { close(); });
      worker_.join();
    }
    file_pool_.join();
    approval_pool_.join();
#ifdef __linux__
    ide_setup_pool_.join();
#endif
  }
  void start() {
    store_.on_failure([this] {
      // Stop side effects after a journal fault; close outside the failed SQL stack.
      asio::post(io_, [this] {
        std::cerr << Json{{"event", "storage_fault"}, {"time", now()}}.dump() << '\n';
        close();
      });
    });
    file_store_.on_failure([this] { asio::post(io_, [this] { close(); }); });
    asio::post(io_, [this] {
#ifndef COC_COMPONENT_TEST
      endpoint_ = std::make_unique<EndpointService>(
          store_, config_.at("hostId"), [this](const Json &d) { send_wire(d); },
          [this](const Json &d) { receive(d, true); });
#endif
      config_["projects"] = projects_.list().at("projects");
      project_control_ = std::make_unique<ProjectControl>(io_, config_, [this](Json d) {
        if (d.contains("requestId") && !d.contains("revision"))
          d["revision"] = projects_.list().at("revision");
        return manage_projects(d);
      });
      wait_signal();
      updater_.request();
      check_update();
      connect();
      restore_sessions();
      maintain();
    });
    worker_ = std::thread([this] {
      for (;;) {
        try {
          io_.run();
          break;
        } catch (const std::exception &error) {
          std::cerr << Json{{"event", "executor_failure"}, {"error", error_data(error)}}.dump()
                    << '\n';
          close();
        }
      }
      if (update_restart_ || remote_restart_)
        asio::post(relay_io_, [this] { relay_io_.stop(); });
      relay_work_.reset();
    });
  }
  void restore_sessions() {
    for (const auto &entry : store_.take_restarts()) {
      const auto previous = entry.at("session").get<std::string>();
      if (previous.rfind(config_.at("hostId").get<std::string>() + "~", 0) != 0)
        continue;
      try {
        const auto old = store_.get(previous);
        if (old.at("mode") != "web" || old.value("archived", false) || !old.contains("threadId"))
          continue;
        const Json args = {{"projectId", old.at("projectId")},
                           {"mode", "web"},
                           {"threadId", old.at("threadId")},
                           {"external", old.value("external", false)},
                           {"cwAccountId", old.value("cwAccountId", "")}};
        const Json intent = {{"requestId", uuid()},
                             {"instance", store_.operation_instance()},
                             {"owner", delivery_digest("agent-restart:" + previous)}};
        const auto key =
            store_.operation_begin(intent, "create", args).at("key").get<std::string>();
        auto finish = [this, key, args, intent, previous,
                       interrupted = entry.at("interrupted") == 1](Json session, Json error) {
          store_.operation_finish(key, error.is_null() ? Json{{"data", session}}
                                                       : Json{{"error", error}});
          store_.operation_ack(intent, "create", args);
          std::cerr << Json{{"event", "session_restore"},
                            {"previous", previous},
                            {"result", error.is_null() ? "ready" : error.value("code", "ERROR")}}
                           .dump()
                    << '\n';
          if (!error.is_null() || stopped_)
            return;
          send({{"type", "sessions-changed"}});
          if (interrupted && !session.value("external", false)) {
            try {
              continue_after_restart(session);
            } catch (const std::exception &failure) {
              std::cerr << Json{{"event", "session_continue_failed"},
                                {"code", error_data(failure).at("code")}}
                               .dump()
                        << '\n';
            }
          }
        };
        try {
          control("create", args, finish, "", key, previous);
        } catch (const std::exception &failure) {
          finish(nullptr, error_data(failure));
        }
      } catch (const std::exception &failure) {
        std::cerr << Json{{"event", "session_restore"},
                          {"previous", previous},
                          {"result", error_data(failure).at("code")}}
                         .dump()
                  << '\n';
      }
    }
  }
  void continue_after_restart(const Json &session) {
    const auto id = session.at("id").get<std::string>();
    const auto rt = runtimes_.at(id);
    check_busy(session);
    const std::string text =
        "Agent "
        "重启前的任务被中断。请先核对对话、工作区和已有执行结果，确认进度，只继续尚未完成的步骤。不"
        "要重复已完成的操作，结果不确定或需要授权时请先询问。";
    const Json params = {
        {"threadId", session.at("threadId")},
        {"input",
         Json::array({{{"type", "text"}, {"text", text}, {"text_elements", Json::array()}}})}};
    // This turn has no browser delivery stream. Give it a distinct, interruptible identity.
    rt->restart_task = {{"requestId", uuid()},
                        {"stream", uuid()},
                        {"controlEpoch", 1},
                        {"instance", store_.delivery_instance()},
                        {"owner", "agent-restart"}};
    rt->process->request(
        "turn/start", params,
        [this, id](Json, Json error) {
          if (error.is_null() || !runtimes_.count(id))
            return;
          auto current = store_.get(id);
          if (error.value("code", "") != "RESULT_UNKNOWN" && !current.contains("turnId")) {
            current["running"] = false;
            store_.save(current);
          }
          emit(id, "warning",
               {{"message", "Restart continuation unconfirmed. Check progress before retrying."}});
        },
        [this, id, params, text, rt] {
          if (stopped_ || store_.get(id).at("state") != "ready")
            throw Error("SESSION_CLOSED", "Stopped before restart continuation");
          flush_events();
          publish(id, store_.history_turn_admit(id, params,
                                                {{"text", text},
                                                 {"requestId", rt->restart_task.at("requestId")},
                                                 {"automatic", true}},
                                                rt->restart_task, true));
        });
  }
  void wait_signal() {
#ifndef _WIN32
    signals_.add(SIGUSR1);
#endif
    signals_.async_wait([this](auto ec, int signal) {
      if (ec)
        return;
#ifndef _WIN32
      if (signal == SIGUSR1) {
        retry_.cancel();
        asio::post(relay_io_, [this] {
          if (socket_)
            socket_->close();
          asio::post(io_, [this] {
            retry_.cancel();
            connect();
          });
        });
        wait_signal();
        return;
      }
#endif
      exit_requested_ = true;
      close();
    });
  }
  void disconnected(unsigned code) {
    if (ide_)
      ide_->close();
    ide_.reset();
    if (endpoint_)
      endpoint_->disconnected();
    terminals_.clear();
    history_routes_.clear();
    history_retry_.cancel();
    for (auto &[id, r] : runtimes_)
      if (!r->detached)
        r->detached = now();
    if (stopped_)
      return;
    std::cerr << "Relay disconnected (code " << code
              << "); retrying in 30 seconds; Agent continues running\n";
    retry_.expires_after(std::chrono::seconds(30));
    retry_.async_wait([this](auto ec) {
      if (!ec)
        connect();
    });
  }
  void connect() {
    if (stopped_)
      return;
    asio::post(relay_io_, [this] {
      if (stopped_)
        return;
      socket_ = connect_socket(
          relay_io_, relay_url(config_["relayUrl"]), config_["token"],
          [this](Json d) {
            const auto bytes = d.dump().size();
            if (inbound_.fetch_add(bytes) + bytes > max_queue) {
              inbound_.fetch_sub(bytes);
              socket_->close();
              return;
            }
            asio::post(io_, [this, d = std::move(d), bytes] {
              inbound_.fetch_sub(bytes);
              if (stopped_)
                return;
              try {
                receive(d);
              } catch (const std::exception &error) {
                std::cerr
                    << Json{{"event", "relay_message_failure"}, {"error", error_data(error)}}.dump()
                    << '\n';
                asio::post(relay_io_, [this] {
                  if (socket_)
                    socket_->close();
                });
              }
            });
          },
          [this](unsigned code) { asio::post(io_, [this, code] { disconnected(code); }); });
      socket_->keepalive();
      socket_->start();
    });
  }
  void send(const Json &d) {
    if (endpoint_ && endpoint_->outgoing(d))
      return;
#ifdef COC_COMPONENT_TEST
    send_wire(d);
#else
    throw Error("INVALID_REQUEST", "Business output requires an endpoint route");
#endif
  }
  void send_wire(const Json &d) {
    auto envelope = d;
    envelope["v"] = 1;
    auto encoded = envelope.dump();
    const auto bytes = encoded.size();
    if (bytes > max_frame)
      throw Error("MESSAGE_TOO_LARGE", "Outgoing frame exceeds transport budget");
    if (outbound_.fetch_add(bytes) + bytes > max_queue) {
      outbound_.fetch_sub(bytes);
      asio::post(relay_io_, [this] {
        if (socket_)
          socket_->close();
      });
      return;
    }
    asio::post(relay_io_, [this, encoded = std::move(encoded), bytes]() mutable {
      outbound_.fetch_sub(bytes);
      if (socket_ && !stopped_)
        socket_->send_text(std::move(encoded));
    });
  }
  void delivery_reply(const std::string &id, const Json &context, const Json &payload) {
    const auto stream = context.at("stream").get<std::string>();
    const auto seq = context.at("seq").get<int64_t>();
    store_.delivery_finish(stream, seq, payload);
    const auto record = store_.delivery_record(stream, seq);
    if (record.at("resultBody").is_null())
      return;
    auto rt = runtimes_.find(id);
    if (rt == runtimes_.end())
      return;
    send({{"type", "notice"},
          {"sessionId", id},
          {"epoch", context.at("epoch")},
          {"payload",
           {{"type", "delivery-result"},
            {"stream", stream},
            {"lane", context.at("lane")},
            {"seq", seq},
            {"resultStream", record.at("resultStream")},
            {"resultSeq", record.at("resultSeq")},
            {"resultEnd", record.at("resultEnd")},
            {"resultBody", record.at("resultBody")},
            {"resultDigest", record.at("resultDigest")},
            {"heads", store_.delivery_heads(id)},
            {"window", store_.delivery_window(stream)}}}});
  }
  bool remember_approval(const std::shared_ptr<Runtime> &rt, const std::string &key,
                         const Json &rpc, bool unsupported = false,
                         std::shared_ptr<void> reservation = {}) {
    if (key.size() > 521)
      throw Error("INVALID_REQUEST", "Approval identity exceeds its budget");
    const auto found = rt->approvals.find(key);
    if (found != rt->approvals.end()) {
      if (found->second.rpc != rpc)
        throw Error("IDEMPOTENCY_CONFLICT", "Server reused an unresolved approval ID");
      return false;
    }
    if (!reservation)
      reservation = reserve_approval(rt->resources, rpc);
    Approval approval{rpc, now(), false, unsupported};
    approval.reservation = std::move(reservation);
    rt->approvals.emplace(key, std::move(approval));
    return true;
  }
  void discard_finished_commands(const std::string &id, const std::shared_ptr<Runtime> &rt) {
    for (auto queued = rt->commands.begin(); queued != rt->commands.end();) {
      const auto &context = queued->frame.at("delivery");
      if (context.is_null()) {
        ++queued;
        continue;
      }
      const auto record = store_.delivery_record(context.at("stream"), context.at("seq"));
      if (record.is_null() || record.at("phase") != "finished") {
        ++queued;
        continue;
      }
      rt->deliveries.erase(queued->frame.at("payload").value("requestId", ""));
      delivery_reply(id, context, record.at("result"));
      queued = rt->commands.erase(queued);
    }
  }
  void prune_result_routes() {
    for (const auto &[id, rt] : runtimes_) {
      std::set<std::string> executing;
      for (const auto &[key, context] : rt->deliveries)
        executing.insert(context.at("stream").get<std::string>());
      for (auto route = rt->result_routes.begin(); route != rt->result_routes.end();) {
        if (route->second.at("epoch") != rt->epoch ||
            (!executing.count(route->first) && !store_.delivery_result_pending(route->first)))
          route = rt->result_routes.erase(route);
        else
          ++route;
      }
    }
  }
  Json runtime_usage() {
    auto result = RuntimeResources::usage();
    size_t routes = 0, route_bytes = 0;
    for (const auto &[id, rt] : runtimes_)
      for (const auto &[stream, context] : rt->result_routes) {
        ++routes;
        route_bytes += stream.size() + context.dump().size() + 1024;
      }
    result["resultRoutes"] = {{"records", routes}, {"bytes", route_bytes}};
    return result;
  }
  void notice(const std::string &id, const Json &p) {
    auto r = runtimes_.find(id);
    if (r != runtimes_.end() && p.contains("requestId") && p["requestId"].is_string() &&
        (p.value("type", "") == "ack" || p.value("type", "") == "error")) {
      auto found = r->second->deliveries.find(p["requestId"].get<std::string>());
      if (found != r->second->deliveries.end()) {
        auto context = found->second;
        r->second->deliveries.erase(found);
        delivery_reply(id, context, p);
        return;
      }
    }
    if (r != runtimes_.end())
      send({{"type", "notice"},
            {"sessionId", id},
            {"epoch", r->second->epoch},
            {"heads", store_.delivery_heads(id)},
            {"payload", p}});
  }
  void history_schedule() {
    history_retry_.cancel();
    int64_t earliest = 0;
    for (const auto &[key, route] : history_routes_) {
      const auto due = route.value("retryAt", int64_t(0));
      if (due && (!earliest || due < earliest))
        earliest = due;
    }
    if (!earliest || stopped_)
      return;
    history_retry_.expires_after(std::chrono::milliseconds(std::max(int64_t(1), earliest - now())));
    history_retry_.async_wait([this](auto ec) {
      if (ec || stopped_)
        return;
      try {
        for (auto &[key, route] : history_routes_) {
          const auto due = route.value("retryAt", int64_t(0));
          if (due && due <= now())
            history_notify(route);
        }
        history_schedule();
      } catch (const std::exception &error) {
        std::cerr << Json{{"event", "history_retry_failure"}, {"error", error_data(error)}}.dump()
                  << '\n';
        close();
      }
    });
  }
  void history_notify(Json &route) {
    if (route.value("expired", false) || route.value("retryAt", int64_t(0)) > now())
      return;
    Json state;
    try {
      state = store_.history_hint(route);
    } catch (const Error &error) {
      if (error.code != "STREAM_CLOSED")
        throw;
      route.erase("retryAt");
      route["expired"] = true;
      send({{"type", "history-notice"},
            {"sessionId", route.at("sessionId")},
            {"route", route.at("route")},
            {"payload",
             {{"type", "error"},
              // Asynchronous notices identify the subscription, not a request.
              // EndpointService keeps request IDs only for direct responses.
              {"stream", route.at("stream")},
              {"instance", route.at("instance")},
              {"exchangeId", route.at("exchangeId")},
              {"error",
               {{"code", "HISTORY_SUBSCRIPTION_EXPIRED"},
                {"message", "History subscription exceeded its retention window"}}}}}});
      return;
    }
    if (state.at("maxRevision") <= state.at("receivedRevision")) {
      route.erase("retryAt");
      route["attempts"] = 0;
      return;
    }
    state["type"] = "history-dirty";
    send({{"type", "history-notice"},
          {"sessionId", route.at("sessionId")},
          {"route", route.at("route")},
          {"payload", state}});
    const auto attempt = route.value("attempts", 0);
    route["retryAt"] = now() + recovery_delay(attempt);
    route["attempts"] = std::min(attempt + 1, 3);
  }
  void publish(const std::string &id, const Json &event) {
    if (event.is_null())
      return;
    auto r = runtimes_.find(id);
    if (r != runtimes_.end()) {
      const auto previous = r->second->published_revision;
      const auto maximum = std::max(previous, event.value("revision", event["seq"].get<int64_t>()));
      r->second->published_revision = maximum;
      send({{"type", "event"},
            {"sessionId", id},
            {"epoch", r->second->epoch},
            {"payload",
             {{"type", "event"},
              {"event", event},
              {"previousRevision", previous},
              {"maxRevision", maximum}}}});
    }
    for (auto &[route, subscription] : history_routes_)
      if (subscription.at("sessionId") == id)
        history_notify(subscription);
    history_schedule();
  }
  void flush_events() {
    if (buffered_events_.empty())
      return;
    event_timer_.cancel();
    auto entries = std::move(buffered_events_);
    buffered_events_ = Json::array();
    buffered_bytes_ = 0;
    const auto began = std::chrono::steady_clock::now();
    const auto results = store_.event_batch(entries);
    ++event_batches_;
    event_count_ += entries.size();
    event_batch_max_us_ =
        std::max(event_batch_max_us_, int64_t(std::chrono::duration_cast<std::chrono::microseconds>(
                                                  std::chrono::steady_clock::now() - began)
                                                  .count()));
    // Projections are cumulative. Publish only the latest committed revision of
    // each stream, in revision order; original deltas may later be reclaimed
    // only after their durable projections have been verified.
    std::map<int64_t, size_t> latest;
    for (size_t i = 0; i < results.size(); ++i)
      latest[results[i]["seq"].get<int64_t>()] = i;
    for (size_t i = 0; i < results.size(); ++i)
      if (latest.at(results[i]["seq"].get<int64_t>()) == i)
        publish(entries[i]["session"], results[i]);
  }
  Json emit(const std::string &id, const std::string &type, const Json &data) {
    const bool delta = type == "item/agentMessage/delta" ||
                       type == "item/commandExecution/outputDelta" ||
                       type == "item/fileChange/outputDelta";
    auto safe = redact(data);
    if (!delta) {
      flush_events();
      auto event = store_.event(id, type, safe);
      publish(id, event);
      return event;
    }
    const auto bytes = safe.dump().size();
    if (buffered_bytes_ + bytes > 128 * 1024)
      flush_events();
    if (buffered_events_.empty()) {
      event_timer_.expires_after(std::chrono::milliseconds(10));
      event_timer_.async_wait([this](auto ec) {
        if (!ec)
          flush_events();
      });
    }
    buffered_events_.push_back(
        {{"session", id}, {"type", type}, {"data", std::move(safe)}, {"time", now()}});
    buffered_bytes_ += bytes;
    if (buffered_events_.size() >= 128 || buffered_bytes_ >= 128 * 1024)
      flush_events();
    return nullptr;
  }
  Json manage_projects(const Json &d, const std::string &owner = "local") {
    if (stopped_)
      throw Error("HOST_OFFLINE", "Agent is stopping");
    auto result = projects_.request(
        d,
        [this](const std::string &id) {
          for (const auto &job : python_projects_)
            if (job.second == id)
              return true;
          if (terminals_.busy(id) || file_requests_ || listing_threads_ || history_readers_ ||
              !archive_loading_.empty())
            return true;
          for (const auto &s : store_.sessions(true))
            if (s.at("projectId") == id && runtimes_.count(s.at("id").get<std::string>()))
              return true;
          return false;
        },
        owner);
    config_["projects"] = projects_.list().at("projects");
    if (d.contains("requestId"))
      send({{"type", "projects-changed"}});
    return result;
  }
  Json project(const std::string &id) {
    for (auto &p : config_["projects"])
      if (p["id"] == id) {
        auto path = p["path"].get<std::string>();
        std::error_code ec;
        const auto real = std::filesystem::canonical(std::filesystem::u8path(path), ec);
        if (ec || !std::filesystem::is_directory(real, ec) || ec)
          throw Error("PROJECT_UNAVAILABLE", "Project directory is unavailable");
        if (real.u8string() != path)
          throw Error("PATH_CHANGED", "Project real path changed");
        return p;
      }
    throw Error("PROJECT_NOT_FOUND", "Project not registered");
  }
  void validate_terminal(const Json &d) {
    const auto p = project(d.at("projectId"));
    const auto id = d.at("sessionId").get<std::string>();
    const auto session = store_.get(id);
    const auto control = store_.control_state(id);
    const auto rt = runtimes_.find(id);
    const auto proof = d.at("control");
    if (session.at("projectId") != p.at("id") || session.at("mode") != "web" ||
        session.value("external", false) || session.at("state") != "ready" || control.is_null() ||
        proof.at("controlEpoch") != control.at("controlEpoch") ||
        proof.at("controlId") != control.at("controlId") ||
        proof.at("owner") != control.at("owner") || d.at("owner") != control.at("owner") ||
        rt == runtimes_.end() || proof.at("connectionGeneration") != rt->second->epoch ||
        rt->second->detached)
      throw Error("STALE_CONTROLLER", "Terminal requires active web project controller");
    if (d.at("operation") == "open") {
      if (session.value("running", false) || rt->second->busy)
        throw Error("PROJECT_BUSY", "Assistant is executing in this project");
      check_busy(session);
      for (const auto &other : store_.sessions(true))
        if (other["id"] != session["id"] && other["projectId"] == session["projectId"] &&
            other["state"] == "ready" && other.value("running", false))
          throw Error("PROJECT_BUSY", "Another session is executing in this project");
    }
  }
  void terminal_stream(const Json &d) {
    const auto route = d.value("route", "");
    if (d.value("detached", false)) {
      terminals_.detach(route);
      return;
    }
    const auto scope = d.at("scope");
    const auto emit = [this, route, scope](Json frame) {
      try {
        validate_terminal(scope);
      } catch (const std::exception &error) {
        terminals_.detach(route);
        frame = {{"type", "error"}, {"error", error_data(error)}};
      }
      send({{"type", "terminal-stream"},
            {"route", route},
            {"terminalId", scope.at("terminalId")},
            {"sessionId", scope.at("sessionId")},
            {"frame", frame}});
    };
    try {
      validate_terminal(scope);
      terminals_.stream(scope, route, d.at("frame"), emit);
    } catch (const std::exception &error) {
      emit({{"type", "error"}, {"error", error_data(error)}});
      terminals_.detach(route);
    }
  }
#ifdef __linux__
  void setup_ide(const Json &command) {
    if (command == Json{{"action", "status"}})
      return;
    if (ide_installing_)
      return;
    const auto host = config_.at("hostId").get<std::string>();
    const char *home = std::getenv("HOME");
    if (!valid_id(host) || !home || *home != '/' || geteuid() == 0)
      throw Error("IDE_SETUP_UNAVAILABLE", "A Linux user service account is required");
    const auto assets = std::filesystem::path(home) / ".local/lib/coc/ide-setup";
    ide_installing_ = true;
    ide_error_.clear();
    asio::post(ide_setup_pool_, [this, host, assets] {
      std::string error;
      try {
        PrivateLock setup_lock(assets / "installation");
        save_private_text(assets / "installer", ide_installer);
        save_private_text(assets / "launcher", ide_launcher);
        save_private_text(assets / "service", ide_unit);
        std::vector<std::string> args = {"/usr/bin/timeout",
                                         "600",
                                         "/usr/bin/python3",
                                         (assets / "installer").string(),
                                         host,
                                         "--accept-server-license-terms"};
        std::vector<char *> argv;
        for (auto &arg : args)
          argv.push_back(arg.data());
        argv.push_back(nullptr);
        pid_t pid;
        int status = -1;
        if (posix_spawn(&pid, argv[0], nullptr, nullptr, argv.data(), environ) == 0) {
          while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
          }
        }
        if (status != 0)
          throw Error("IDE_SETUP_FAILED",
                      "Installation failed. See the coc-agent user service log.");
        PrivateLock lock(config_file_);
        auto config = read_json(config_file_);
        if (config.at("hostId") != host)
          throw Error("CONFIG_CHANGED", "Agent identity changed during installation");
        config["vscodeWeb"] = true;
        save_private(config_file_, config);
      } catch (const std::exception &e) {
        error = e.what();
      }
      asio::post(io_, [this, error] {
        ide_installing_ = false;
        ide_error_ = error;
        if (error.empty()) {
          config_["vscodeWeb"] = true;
          send_wire({{"type", "ide-enabled"}});
        }
      });
    });
  }
#endif
  void receive(const Json &d, bool endpoint = false) {
#ifdef __linux__
    if (!endpoint && d.value("type", "") == "ide-start") {
      if (config_.value("vscodeWeb", false) && d.contains("ticket")) {
        const auto host = config_.at("hostId").get<std::string>();
        const char *runtime = std::getenv("XDG_RUNTIME_DIR");
        if (!valid_id(host) || !runtime || runtime[0] != '/')
          return;
        if (ide_)
          ide_->close();
        ide_ = connect_ide(io_, relay_url(config_["relayUrl"]), host, d.at("ticket"),
                           std::string(runtime) + "/coc-vscode-" + host + "/editor.sock");
      }
      if (config_.value("vscodeWeb", false) && !ide_start_pending_) {
        ide_start_pending_ = true;
        const auto unit = "coc-vscode@" + config_.at("hostId").get<std::string>() + ".service";
        asio::post(file_pool_, [this, unit] {
          std::vector<std::string> args = {"systemctl",         "--user", "--no-block",
                                           "--no-ask-password", "start",  unit};
          std::vector<char *> argv;
          for (auto &arg : args)
            argv.push_back(arg.data());
          argv.push_back(nullptr);
          pid_t pid;
          int status = -1;
          if (posix_spawn(&pid, "/usr/bin/systemctl", nullptr, nullptr, argv.data(), environ) ==
              0) {
            while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
            }
          }
          if (status != 0)
            std::cerr << "Unable to start VS Code Web user service\n";
          asio::post(io_, [this] { ide_start_pending_ = false; });
        });
      }
      return;
    }
#endif
    flush_events();
    if (!endpoint) {
#ifndef COC_COMPONENT_TEST
      if (endpoint_ && endpoint_->receive(d))
        return;
      const auto kind = d.value("type", "");
      if (kind != "channel-welcome" && kind != "channel-registered" && kind != "change")
        throw Error("UPGRADE_REQUIRED", "Encrypted endpoint channel required");
#endif
    }
    if (d.value("v", 1) != 1)
      throw Error("PROTOCOL_MISMATCH", "Unsupported relay protocol");
    auto type = d.value("type", "");
    if (type == "terminal-stream") {
      terminal_stream(d);
      return;
    }
    if (type == "history-detached") {
      history_routes_.erase(d.value("route", ""));
      history_schedule();
      return;
    }
    if (type == "ide-setup-request" && endpoint) {
      Json reply = {{"type", "management-result"},
                    {"wire", d.at("wire")},
                    {"endpointLink", d.at("endpointLink")}};
#ifdef __linux__
      try {
        setup_ide(d.at("data"));
        reply["result"] = {{"enabled", config_.value("vscodeWeb", false)},
                           {"installing", ide_installing_},
                           {"error", ide_error_}};
      } catch (const std::exception &e) {
        reply["error"] = error_data(e);
      }
#else
      reply["error"] = {{"code", "UNSUPPORTED_PLATFORM"}, {"message", "Linux Agent required"}};
#endif
      send(reply);
      return;
    }
    if (type == "management-request") {
      Json reply = {{"type", "management-result"}, {"wire", d.value("wire", "")}};
      if (d.contains("endpointLink"))
        reply["endpointLink"] = d.at("endpointLink");
      bool restart = false;
      try {
        if (d.at("data").value("action", "") == "metadata")
          reply["result"] = remote_config_.metadata();
        else
          reply["result"] = remote_config_.request(
              d.at("data"),
              !runtimes_.empty() || !python_projects_.empty() || file_requests_ || listing_threads_,
              restart);
      } catch (const std::exception &error) {
        reply["error"] = error_data(error);
      }
      send(reply);
      if (restart) {
        remote_restart_ = true;
        remote_restart_timer_.expires_after(std::chrono::seconds(2));
        remote_restart_timer_.async_wait([this](auto ec) {
          if (!ec)
            close();
        });
      }
      return;
    }
    if (type == "channel-welcome") {
      Json registration = {{"type", "channel-register"}};
#ifdef __linux__
      if (config_.value("vscodeWeb", false))
        registration.update(Json{{"vscodeWeb", true}, {"ideRelay", true}});
#endif
      const auto latest = read_json(config_file_);
      for (const auto *field : {"wakeUrl", "adminEmail", "accessEmails", "displayName"})
        if (latest.contains(field))
          registration[field] = latest.at(field);
      send_wire(registration);
      return;
    }
    if (type == "channel-registered") {
      if (negotiated_)
        updater_.request();
      negotiated_ = true;
      check_client_requests();
      std::cout << "Agent connected: " << config_.at("hostId").get<std::string>() << "\n"
                << std::flush;
      return;
    }
    if (type == "hello") {
#ifdef COC_COMPONENT_TEST
      // Component executable only: exercise the unchanged business engine with
      // deterministic internal frames. This code is absent from release builds.
      send_wire({{"type", "capabilities"},
                 {"delivery", 2},
                 {"demand", 1},
                 {"deliveryInstance", store_.delivery_instance()}});
      negotiated_ = true;
      check_client_requests();
      std::cout << "Agent connected: " << config_.at("hostId").get<std::string>() << "\n"
                << std::flush;
      return;
#else
      throw Error("UPGRADE_REQUIRED", "Encrypted channel relay required");
#endif
    }

    if (type == "change") {
      if (d.value("scope", "") == "requests")
        check_client_requests();
      if (d.value("scope", "") == "release") {
        const auto version = d.value("version", "");
        if (!version.empty() && store_.cache_get("announced-release") != version) {
          store_.cache_put("announced-release", version);
          updater_.request();
          check_update();
        }
      }
      return;
    }
    if (type == "control") {
      const auto request = d.at("requestId");
      const auto action = d.value("action", "");
      const auto args = d.value("data", Json::object());
      auto respond = [this, request, action, started = now(),
                      session_id = args.value("sessionId", "")](Json envelope, Json receipt) {
        const auto error = envelope.value("error", Json());
        std::cerr << Json{{"event", "control_result"},
                          {"requestId", request},
                          {"action", action},
                          {"durationMs", now() - started},
                          {"errorCode", error.is_null() ? Json() : error.value("code", Json())}}
                         .dump()
                  << '\n';
        Json result = {{"type", "result"}, {"requestId", request}};
        result.update(envelope);
        if (!receipt.is_null())
          result["intent"] = receipt;
        if (!session_id.empty() && action != "history")
          result["heads"] = store_.delivery_heads(session_id);
        if (result.dump().size() > max_frame)
          result = {{"type", "result"},
                    {"requestId", request},
                    {"error",
                     {{"code", "MESSAGE_TOO_LARGE"},
                      {"message", "Control result exceeds frame budget"}}}};
        send(result);
      };
      std::string operation_key;
      Json intent;
      try {
        const bool background = action == "python" && args.value("async", false);
        const auto running = [&] { respond({{"data", {{"status", "running"}}}}, nullptr); };
        const bool write = operation_write(action, args);
        if (write && !d.contains("intent"))
          throw Error("UPGRADE_REQUIRED", "Write commands require a persisted original operation");
        if (d.contains("intent")) {
          intent = operation_intent(d.at("intent"));
          if (!write)
            throw Error("INVALID_REQUEST", "Original operation identity requires a write command");
          if (intent.value("ack", false)) {
            respond({{"data", store_.operation_ack(intent, action, args)}}, intent);
            return;
          }
          const auto original = store_.operation_begin(intent, action, args);
          const bool reconcile_thread =
              action == "threadManage" && !store_.thread_job(original.at("key")).is_null();
          if (original.contains("result") && !reconcile_thread) {
            respond(original.at("result"), intent);
            return;
          }
          if (background && original.at("state") == "started") {
            if (!python_projects_.count(original.at("key").get<std::string>()))
              throw Error("RESULT_UNKNOWN", "Python task ended without a recorded result");
            running();
            return;
          }
          if (original.at("state") != "new" && !reconcile_thread)
            throw Error("RESULT_PENDING", "Original operation is still executing");
          if (reconcile_thread && managing_thread_)
            throw Error("RESULT_PENDING", "Thread management original request is still executing");
          operation_key = original.at("key");
          if (action == "python")
            python_projects_.emplace(operation_key, args.at("projectId").get<std::string>());
        }
        control(
            action, args,
            [this, operation_key, intent, respond, action, background](Json data, Json error) {
              if (action == "python")
                python_projects_.erase(operation_key);
              Json envelope = error.is_null() ? Json{{"data", data}} : Json{{"error", error}};
              if (action == "threadManage" && !error.is_null() &&
                  !store_.thread_job(operation_key).is_null()) {
                respond({{"error",
                          {{"code", "RESULT_UNKNOWN"},
                           {"message", "Codex thread mutation is unconfirmed; retry the same "
                                       "original request to reconcile"}}}},
                        nullptr);
                return;
              }
              if (!operation_key.empty()) {
                try {
                  envelope = store_.operation_finish(operation_key, envelope);
                } catch (const std::exception &failure) {
                  // A response without the receipt is not a durable terminal result.
                  if (!background)
                    respond({{"error", error_data(failure)}}, nullptr);
                  return;
                }
              }
              if (!background)
                respond(envelope, intent);
            },
            intent.is_null() ? "" : intent.at("owner").get<std::string>(), operation_key);
        if (background)
          running();
      } catch (const std::exception &e) {
        auto error = error_data(e);
        Json envelope = {{"error", error}};
        if (action == "python")
          python_projects_.erase(operation_key);
        if (!operation_key.empty() && action == "threadManage" &&
            !store_.thread_job(operation_key).is_null()) {
          respond({{"error",
                    {{"code", "RESULT_UNKNOWN"},
                     {"message", "Resume the same original thread management request"}}}},
                  nullptr);
          return;
        }
        if (!operation_key.empty()) {
          try {
            envelope = store_.operation_finish(operation_key, envelope);
          } catch (const std::exception &failure) {
            respond({{"error", error_data(failure)}}, nullptr);
            return;
          }
          respond(envelope, intent);
        } else
          respond(envelope, nullptr);
      }
      return;
    }
    auto id = d.value("sessionId", "");
    if (type == "delivery-receipt") {
      const auto stream = d.at("stream").get<std::string>();
      store_.delivery_scope(stream, id);
      store_.delivery_verify(stream, d);
      if (d.at("instance") != store_.delivery_instance() ||
          store_.get(id).at("mode") != d.at("mode"))
        throw Error("FORBIDDEN", "Wrong result receipt scope");
      store_.delivery_result_ack(stream, d.at("received"), d.at("receivedBytes"));
      prune_result_routes();
      return;
    }
    auto it = runtimes_.find(id);
    if (it == runtimes_.end())
      return;
    auto rt = it->second;
    const auto incoming_epoch = d.value("epoch", int64_t(-1));
    if (rt->epoch != incoming_epoch)
      return;
    if (type == "delivery-output") {
      try {
        const auto received = d.at("received").get<int64_t>();
        const auto credit = d.at("credit").get<int64_t>();
        const auto byte_credit = d.at("byteCredit").get<int64_t>();
        const auto stream = "rpc-output:" + id;
        auto state = store_.output_state(stream);
        if (credit < received || credit - received > 100 || credit > 9007199254740991LL)
          throw Error("INVALID_REQUEST", "Invalid output credit");
        if (d.value("replay", false) && received < state.at("acked").get<int64_t>())
          throw Error("DELIVERY_STATE_MISMATCH", "Receiver lost acknowledged output state");
        store_.output_ack(stream, received, byte_credit);
        state = store_.output_state(stream);
        rt->rpc_delivery = true;
        rt->rpc_credit = std::max(rt->rpc_credit, credit);
        rt->rpc_byte_credit = std::max(rt->rpc_byte_credit, byte_credit);
        if (d.value("replay", false))
          rt->rpc_sent = state.at("acked");
        flush_rpc_output(id, rt);
      } catch (const std::exception &error) {
        notice(id, {{"type", "delivery-rejected"}, {"error", error_data(error)}});
      }
      return;
    }
    if (type == "web" || type == "rpc") {
      const auto payload = type == "web" ? web_command(d.at("payload")) : d.at("payload");
      const auto action = payload.value("action", "");
      const auto lane = type == "rpc" ? rpc_delivery_lane(payload)
                                      : (action == "sync" || action == "models" ? ""
                                         : action == "approval" || action == "interrupt" ||
                                                 action == "autoApproval" ||
                                                 action == "queueCancel" || action == "queueRun"
                                             ? "priority"
                                             : "normal");
      if (!lane.empty() && !d.contains("delivery")) {
        notice(id, {{"type", "error"},
                    {"requestId", payload.value("requestId", Json())},
                    {"error",
                     {{"code", "UPGRADE_REQUIRED"},
                      {"message", "Writes require the delivery:2 command window"}}}});
        return;
      }
      if (d.contains("delivery") && d.at("delivery").at("lane") != lane)
        throw Error("INVALID_REQUEST", "Command must use its original delivery lane");
    }
    Json delivery;
    if (d.contains("delivery")) {
      delivery = d.at("delivery");
      const auto stream = delivery.at("stream").get<std::string>();
      const auto body = delivery.at("body").get<std::string>();
      if (Json::parse(body) != d.at("payload"))
        throw Error("IDEMPOTENCY_CONFLICT", "Delivery body does not match forwarded command");
      Json accepted;
      try {
        store_.delivery_scope(stream, id);
        store_.delivery_verify(stream, delivery);
        accepted = store_.delivery_receive(stream, delivery.at("seq"), delivery.at("end"), body);
      } catch (const std::exception &error) {
        const auto info = error_data(error);
        if (info["code"] == "DELIVERY_GAP" || info["code"] == "BACKPRESSURE") {
          notice(id, {{"type", "delivery-window"},
                      {"lane", delivery.at("lane")},
                      {"window", store_.delivery_window(stream)}});
        } else {
          notice(id, {{"type", "delivery-rejected"},
                      {"lane", delivery.at("lane")},
                      {"seq", delivery.at("seq")},
                      {"error", info}});
        }
        return;
      }
      delivery.erase("body"); // The durable command owns the body, not its retry routes.
      delivery["epoch"] = incoming_epoch;
      if (!rt->result_routes.count(stream))
        prune_result_routes();
      rt->result_routes[stream] = delivery;
      notice(id, {{"type", "delivery-window"},
                  {"lane", delivery.at("lane")},
                  {"window", accepted.at("window")}});
      if (accepted.at("accepted") == false ||
          (accepted.contains("record") && !accepted.at("record").is_null() &&
           accepted.at("record").at("phase") == "finished")) {
        const auto record = accepted.at("record");
        if (record.at("phase") == "finished")
          delivery_reply(id, delivery, record.at("result"));
        return;
      }
      const auto payload = d.at("payload");
      const auto key = type == "web" ? payload.at("requestId").get<std::string>()
                                     : (payload.contains("id") && payload.contains("method")
                                            ? "rpc:" + payload.at("id").dump()
                                            : "");
      if (!key.empty()) {
        if (rt->deliveries.count(key)) {
          delivery_reply(
              id, delivery,
              {{"error",
                {{"code", "IDEMPOTENCY_CONFLICT"},
                 {"message", "Request identity is already executing in another delivery slot"}}}});
          return;
        }
        rt->deliveries[key] = delivery;
      }
    }
    if (type == "detach") {
      terminals_.close_session(id);
      rt->detached = now();
      if (d.value("discardIfEmpty", false) && rt->fresh_empty_web && !rt->busy &&
          rt->commands.empty() && rt->deliveries.empty() && rt->approvals.empty()) {
        const auto s = store_.get(id);
        if (s.at("state") == "ready" && !s.value("running", false) &&
            !s.value("autoApproval", false) && s.value("promptQueue", Json::array()).empty())
          stop(id, true);
      }
    } else if (type == "rpc") {
      if (!delivery.is_null() && delivery.at("lane") == "normal" && rt->cli_delivery_stream.empty())
        rt->cli_delivery_stream = delivery.at("stream").get<std::string>();
      if (!delivery.is_null() && !store_.delivery_start(delivery.at("stream"), delivery.at("seq")))
        return;
      const bool one_way = !d.at("payload").contains("id") || !d.at("payload").contains("method");
      if (one_way)
        rt->immediate_delivery = delivery;
      if (!delivery.is_null())
        rt->rpc_delivery = true;
      cli(id, d.at("payload"));
      rt->immediate_delivery = nullptr;
      if (!delivery.is_null() &&
          (!d.at("payload").contains("id") || !d.at("payload").contains("method"))) {
        delivery_reply(id, delivery, nullptr);
      }
    } else if (type == "web") {
      const auto payload = d.at("payload");
      const auto action = payload.value("action", "");
      if (action == "interrupt" || action == "approval" || action == "autoApproval" ||
          action == "queueCancel" || action == "queueRun") {
        std::shared_ptr<void> reservation;
        try {
          reservation =
              rt->resources->reserve(RuntimeResource::priority, 8 * payload.dump().size() + 16384);
        } catch (const std::exception &error) {
          notice(id, {{"type", "error"},
                      {"requestId", payload.value("requestId", Json())},
                      {"error", error_data(error)}});
          return;
        }
        if (!delivery.is_null() &&
            !store_.delivery_start(delivery.at("stream"), delivery.at("seq")))
          return;
        const auto complete = [this, id, payload, reservation](Json, Json error) {
          if (!error.is_null())
            notice(id, {{"type", "error"},
                        {"requestId", payload.value("requestId", Json())},
                        {"error", error}});
        };
        try {
          web(id, payload, complete);
        } catch (const std::exception &error) {
          complete(nullptr, error_data(error));
        }
        return;
      }
      try {
        auto reservation =
            rt->resources->reserve(RuntimeResource::command, 8 * payload.dump().size() + 16384);
        rt->commands.push_back(
            {{{"epoch", rt->epoch}, {"payload", payload}, {"delivery", delivery}},
             std::move(reservation)});
      } catch (const std::exception &error) {
        notice(id, {{"type", "error"},
                    {"requestId", payload.value("requestId", Json())},
                    {"error", error_data(error)}});
        return;
      }
      drain(id, rt);
    }
  }
  void control(const std::string &action, const Json &d, Completion done,
               const std::string &owner = "", const std::string &operation_key = "",
               const std::string &resumed_from = "") {
    if (action == "delivery") {
      const auto id = d.at("sessionId").get<std::string>();
      const auto session = store_.get(id);
      if (session.at("mode") != d.at("mode"))
        throw Error("FORBIDDEN", "Wrong delivery session mode");
      const auto stream = d.at("stream").get<std::string>();
      const bool priority = d.at("lane") == "priority";
      if (d.contains("instance") && d.at("instance") != store_.delivery_instance())
        throw Error("DELIVERY_STATE_MISMATCH", "Agent result storage instance changed");
      if (!d.contains("exchangeId") || d.contains("seq") || d.contains("contentSeq") ||
          d.contains("streamSerial") || d.contains("creditGeneration"))
        store_.delivery_verify(stream, d);
      else if (d.value("resultReceived", int64_t(0)) != 0 ||
               d.value("resultBytes", int64_t(0)) != 0)
        throw Error("INVALID_REQUEST",
                    "Result acknowledgement requires the original credit allocation");
      Json control_ready;
      if (d.contains("exchangeId") && d.contains("control")) {
        const auto &proof = d.at("control");
        control_ready = store_.control_apply(id, proof.at("controlEpoch"), proof.at("controlId"),
                                             proof.at("owner"));
        control_ready["connectionGeneration"] = proof.at("connectionGeneration");
        control_ready["exchangeId"] = d.at("exchangeId");
        auto runtime = runtimes_.find(id);
        if (runtime != runtimes_.end()) {
          auto rt = runtime->second;
          const auto generation = proof.at("connectionGeneration").get<int64_t>();
          if (generation < rt->epoch)
            throw Error("STALE_CONTROLLER", "Connection generation has already advanced");
          for (auto queued = rt->commands.begin(); queued != rt->commands.end();) {
            const auto context = queued->frame.value("delivery", Json());
            const bool retired =
                context.is_null()
                    ? queued->frame.at("epoch") != generation
                    : store_.delivery_record(context.at("stream"), context.at("seq")).at("phase") ==
                          "finished";
            if (retired)
              queued = rt->commands.erase(queued);
            else
              ++queued;
          }
          for (auto entry = rt->deliveries.begin(); entry != rt->deliveries.end();) {
            const auto &context = entry->second;
            if (store_.delivery_record(context.at("stream"), context.at("seq")).at("phase") ==
                "finished")
              entry = rt->deliveries.erase(entry);
            else
              ++entry;
          }
          // A confirmed OPEN also reconnects an existing generation after relay loss.
          rt->detached = 0;
          if (generation != rt->epoch) {
            terminals_.close_session(id);
            rt->epoch = generation;
            rt->pending_epoch = 0;
            rt->rpc_credit = 0;
            rt->rpc_byte_credit = 0;
            rt->rpc_sent = store_.output_state("rpc-output:" + id).at("acked");
          }
        }
      }
      auto window = store_.delivery_open(stream, id, priority ? 4 : 16,
                                         priority ? 512 * 1024 : 2 * 1024 * 1024,
                                         priority ? "priority" : "normal");
      if (!control_ready.is_null()) {
        store_.delivery_bind(stream, control_ready.at("controlEpoch"),
                             control_ready.at("controlId"));
        auto runtime = runtimes_.find(id);
        if (!priority && session.at("mode") == "cli" && runtime != runtimes_.end() &&
            runtime->second->cli_delivery_stream.empty())
          runtime->second->cli_delivery_stream = stream;
      }
      Json results;
      if (d.contains("resultReceived")) {
        // Read once: this also rejects a recovery snapshot behind the durable ACK.
        // The ACK below only reclaims the prefix, never this suffix page.
        results = store_.delivery_results(stream, d.at("resultReceived"));
        store_.delivery_result_ack(stream, d.at("resultReceived"), d.at("resultBytes"));
        window = store_.delivery_window(stream);
      }
      Json result = {{"window", window}, {"heads", store_.delivery_heads(id)}};
      if (!control_ready.is_null())
        result["controlReady"] = control_ready;
      if (d.contains("contentSeq")) {
        result["content"] =
            store_.delivery_content(stream, d.at("contentSeq"), d.value("offset", int64_t(0)));
        done(result, nullptr);
        return;
      }
      if (d.contains("resultReceived"))
        result["results"] = std::move(results);
      if (d.contains("exchangeId"))
        result["exchangeId"] = d.at("exchangeId");
      if (d.contains("seq")) {
        auto record = store_.delivery_record(stream, d.at("seq"));
        if (record.is_object()) {
          record.erase("body");
          record.erase("result");
          // One body per frame; the completion page already carries this terminal record.
          if (!result.value("results", Json::array()).empty())
            record = nullptr;
        }
        result["record"] = record;
      }
      prune_result_routes();
      done(result, nullptr);
      return;
    }
    if (action == "build") {
      done(Json::parse(COC_BUILD_JSON), nullptr);
      return;
    }
    if (action == "probe") {
      done({{"online", true},
            {"confirmedAt", now()},
            {"deliveryInstance", store_.delivery_instance()},
            {"operationInstance", store_.operation_instance()},
            {"runtimeResources", runtime_usage()}},
           nullptr);
      return;
    }
    if (action == "snapshot") {
      const auto id = d.at("sessionId").get<std::string>();
      auto session = store_.get(id);
      if (session.at("mode") != d.at("mode"))
        throw Error("FORBIDDEN", "Wrong snapshot session mode");
      Json approvals = Json::array();
      const auto runtime = runtimes_.find(id);
      if (runtime != runtimes_.end())
        for (const auto &[key, approval] : runtime->second->approvals)
          approvals.push_back({{"approvalId", key},
                               {"runtimeId", runtime->second->runtime_id},
                               {"approvalVersion", approval.version},
                               {"method", approval.rpc.at("method")},
                               {"params", redact(approval.rpc.value("params", Json::object()))},
                               {"submitted", approval.submitted},
                               {"unsupported", approval.unsupported}});
      Json history = {{"sessionId", id}, {"operation", "page"}};
      for (const auto *field : {"after", "historyVersion", "snapshotGeneration", "toolPreviews"})
        if (d.contains(field))
          history[field] = d.at(field);
      if (d.contains("owner"))
        history["owner"] = d.at("owner");
      control("history", history, [session, approvals, done](Json page, Json error) {
        done({{"session", session}, {"approvals", approvals}, {"history", page}}, error);
      });
      return;
    }
    if (action == "history") {
      if (managing_thread_)
        throw Error("RESULT_PENDING", "Thread management is in progress");
      auto id = d.at("sessionId").get<std::string>();
      auto s = store_.get(id);
      const auto operation = d.value("operation", "page");
      if (operation == "subscribe" || operation == "ack" || operation == "retire") {
        const auto route = d.value("route", "");
        if (!valid_id(route))
          throw Error("INVALID_REQUEST", "History route is required");
        if (operation == "subscribe" && !history_routes_.count(route) &&
            history_routes_.size() >= 128)
          throw Error("BACKPRESSURE", "Online history subscription budget exhausted");
        if (operation != "subscribe") {
          const auto current = history_routes_.find(route);
          if (current == history_routes_.end() ||
              current->second.at("exchangeId") != d.at("exchangeId") ||
              current->second.at("stream") != d.at("stream") ||
              current->second.at("owner") != d.at("owner"))
            throw Error("DELIVERY_STATE_MISMATCH", "History acknowledgement route has retired");
        }
        auto state = store_.history_subscription(d);
        if (operation == "retire") {
          for (auto current = history_routes_.begin(); current != history_routes_.end();) {
            const auto &saved = current->second;
            if (saved.at("sessionId") == d.at("sessionId") && saved.at("owner") == d.at("owner") &&
                saved.at("stream") == d.at("stream") && saved.at("instance") == d.at("instance"))
              current = history_routes_.erase(current);
            else
              ++current;
          }
        } else
          history_routes_[route] = d;
        done(state, nullptr);
        if (operation != "retire")
          history_notify(history_routes_.at(route));
        history_schedule();
        return;
      }
      if (d.value("operation", "page") == "content") {
        if (d.contains("reference")) {
          const auto reference = history_reference_descriptor(d.at("reference"));
          if (d.at("seq") != reference.at("seq") ||
              (d.contains("revision") && d.at("revision") != reference.at("revision")))
            throw Error("INVALID_REQUEST", "History query must match its immutable reference");
          read_history_content(id, d, done);
        } else {
          read_history_content(id, d,
                               [done, tool = d.value("toolRecord", false)](Json page, Json error) {
                                 if (tool && error.is_null())
                                   page["toolRecord"] = true;
                                 done(page, error);
                               });
        }
        return;
      }
      auto page =
          store_.history(id, d.value("before", int64_t(0)), d.value("after", int64_t(-1)),
                         d.value("historyVersion", 2), d.value("snapshotGeneration", int64_t(-1)),
                         d.value("owner", ""), d.value("toolPreviews", false));
      if (d.contains("after") || s.value("archiveDone", true)) {
        done(page, nullptr);
        return;
      }
      if (!page["events"].empty()) {
        page["more"] = true;
        done(page, nullptr);
        return;
      }
      load_archive(id, [this, id, d, done](Json, Json error) {
        if (!error.is_null()) {
          done(nullptr, error);
          return;
        }
        auto page =
            store_.history(id, d.value("before", int64_t(0)), -1, d.value("historyVersion", 2),
                           d.value("snapshotGeneration", int64_t(-1)), d.value("owner", ""));
        if (!store_.get(id).value("archiveDone", true))
          page["more"] = true;
        done(page, nullptr);
      });
      return;
    }
    if (action == "terminal") {
      const auto p = project(d.at("projectId"));
      if (d.at("operation") == "info") {
        auto result = terminals_.metadata();
        result["deliveryInstance"] = store_.delivery_instance();
        done(result, nullptr);
        return;
      }
      validate_terminal(d);
      done(terminals_.request(d, p.at("path")), nullptr);
      return;
    }
    if (action == "python") {
#if defined(__linux__) || defined(__APPLE__)
      const auto cwd = project(d.at("projectId")).at("path").get<std::string>();
      const auto code = d.at("code").get<std::string>();
      if (operation_key.empty() || code.empty() || code.size() > 32000 ||
          code.find('\0') != std::string::npos)
        throw Error("INVALID_REQUEST", "Expected 1 to 32000 bytes of Python source without NUL");
      Json policy = {{"type", "readOnly"}, {"networkAccess", false}};
      if (config_.at("sandbox") == "workspace-write")
        policy = {{"type", "workspaceWrite"},
                  {"networkAccess", false},
                  {"excludeSlashTmp", true},
                  {"excludeTmpdirEnvVar", true}};
      // Standalone Codex execution. No client-supplied executable, cwd, policy or RPC.
      const Json params = {{"command", Json::array({"python3", "-I", "-c", code})},
                           {"cwd", cwd},
                           {"sandboxPolicy", policy},
                           {"timeoutMs", python_timeout_ms(d)},
                           {"outputBytesCap", 8192}};
      auto process = std::make_shared<CodexProcess>(
          io_, config_, cwd, [](Json) {}, [] {}, CodexProcessRole::reader);
      process->start();
      process->initialize([process, params, done](Json, Json error) {
        if (!error.is_null()) {
          process->close();
          done(nullptr, error);
          return;
        }
        process->request("command/exec", params, [process, done](Json result, Json failure) {
          process->close();
          if (failure.is_null() && (!result.is_object() || !result.contains("exitCode") ||
                                    !result["exitCode"].is_number_integer() ||
                                    !result["stdout"].is_string() || !result["stderr"].is_string()))
            failure = {{"code", "INVALID_FRAME"}, {"message", "Invalid Codex execution result"}};
          done(result, failure);
        });
      });
      return;
#else
      throw Error("UNSUPPORTED_ACTION", "Codex Python sandbox requires Linux or macOS");
#endif
    }
    if (action == "files") {
      validate_workspace_upload(d, store_.delivery_instance());
      auto p = project(d.at("projectId"));
      const auto bytes = d.dump().size();
      if (file_requests_ >= 8 || file_bytes_ + bytes > 512 * 1024)
        throw Error("BACKPRESSURE", "File worker queue full");
      ++file_requests_;
      file_bytes_ += bytes;
      auto work = asio::make_work_guard(io_);
      asio::post(file_pool_, [this, p, sandbox = config_["sandbox"], d, done, bytes,
                              work = std::move(work)]() mutable {
        Json result, error;
        try {
          if (stopped_)
            throw Error("HOST_OFFLINE", "Agent is stopping");
          result = files_.request(p["path"], sandbox, d.at("owner"), d);
        } catch (const std::exception &failure) {
          error = error_data(failure);
        }
        asio::post(io_, [this, done, bytes, result = std::move(result), error = std::move(error),
                         work = std::move(work)]() mutable {
          --file_requests_;
          file_bytes_ -= bytes;
          done(std::move(result), std::move(error));
        });
      });
      return;
    }
    if (action == "projectManage") {
      done(manage_projects(d, owner), nullptr);
      return;
    }
    if (action == "projects") {
      done(projects_.list().at("projects"), nullptr);
      return;
    }
    if (action == "threadManage") {
      const auto op = d.value("operation", "");
      if ((op != "archive" && op != "unarchive" && op != "delete") || !d.contains("threadId") ||
          !d.at("threadId").is_string() || !valid_id(d.at("threadId")) || operation_key.empty() ||
          (d.value("mode", "") != "web" && d.value("mode", "") != "cli"))
        throw Error("INVALID_REQUEST", "Invalid thread management request");
      if (op == "delete" && !d.value("confirm", false))
        throw Error("CONFIRMATION_REQUIRED", "Permanent deletion requires explicit confirmation");
      if (managing_thread_ || listing_threads_ || history_readers_ || !archive_loading_.empty())
        throw Error("RESULT_PENDING", "Another history operation is in progress");
      const auto p = project(d.at("projectId"));
      managing_thread_ = true;
      try {
        manage_thread(
            io_, config_, p.at("path"), store_, d, operation_key,
            [this, d](const Json &thread) {
              for (const auto &session : store_.sessions()) {
                if (session.value("threadId", "") != thread.at("id"))
                  continue;
                if (session.at("projectId") != d.at("projectId") ||
                    session.at("mode") != d.at("mode"))
                  throw Error("FORBIDDEN",
                              "Thread has an association outside this credential scope");
                if (runtimes_.count(session.at("id")) || session.value("running", false) ||
                    session.at("state") == "ready" || session.at("state") == "starting" ||
                    session.at("state") == "closing" ||
                    !session.value("promptQueue", Json::array()).empty())
                  throw Error("SESSION_BUSY",
                              "End all associated sessions and resolve queued tasks first");
              }
            },
            [this, done](Json result, Json error) {
              managing_thread_ = false;
              if (error.is_null())
                send({{"type", "sessions-changed"}});
              done(std::move(result), std::move(error));
            });
      } catch (...) {
        managing_thread_ = false;
        throw;
      }
      return;
    }
    if (action == "note") {
      const auto result = store_.update_note(d);
      done(result, nullptr);
      send({{"type", "sessions-changed"}});
      return;
    }
    if (action == "threads") {
      auto p = project(d.at("projectId"));
      if (listing_threads_ || managing_thread_)
        throw Error("BACKPRESSURE", "History query already in progress");
      auto ignore_message = [](Json) {};
      auto process = std::make_shared<CodexProcess>(
          io_, config_, p["path"], ignore_message, [] {}, CodexProcessRole::reader);
      listing_threads_ = true;
      try {
        process->start();
      } catch (...) {
        listing_threads_ = false;
        process->close();
        throw;
      }
      process->initialize([this, process, p, d, done](Json, Json error) {
        if (!error.is_null()) {
          listing_threads_ = false;
          process->close();
          done(nullptr, error);
          return;
        }
        list_conversations(
            [process](Json params, Completion cb) {
              process->request("thread/list", params, std::move(cb));
            },
            p.at("path"), d.value("archived", false), d.value("cursor", Json()),
            [this, process, p, d, done](Json result, Json error) {
              listing_threads_ = false;
              process->close();
              if (!error.is_null()) {
                done(nullptr, error);
                return;
              }
              Json data = Json::array();
              for (auto &t : result.value("data", Json::array())) {
                auto preview = t.value("preview", "");
                if (preview.size() > 500) {
                  size_t end = 500;
                  while (end && (static_cast<unsigned char>(preview[end]) & 0xc0) == 0x80)
                    --end;
                  preview.resize(end);
                }
                data.push_back({{"id", t.at("id")},
                                {"preview", preview},
                                {"name", t.value("name", Json())},
                                {"updatedAt", t.value("updatedAt", int64_t(0))},
                                {"archived", d.value("archived", false)}});
                if (d.value("mode", "") == "web")
                  data.back()["note"] = store_.thread_note(d.at("projectId"), t.at("id"));
              }
              done({{"data", data}, {"nextCursor", result.value("nextCursor", Json())}}, nullptr);
            });
      });
      return;
    }
    if (action == "list") {
      auto page = store_.session_page(d);
      for (auto &session : page["data"])
        if (!session.value("deleted", false))
          session["heads"] = store_.delivery_heads(session.at("id"));
      done(d.value("paged", false) ? page : page["data"], nullptr);
      return;
    }
    if (action == "get") {
      auto info = store_.get(d.at("sessionId"));
      auto it = runtimes_.find(info["id"]);
      if (info.at("mode") == "web" && info.contains("threadId"))
        info["note"] = store_.thread_note(info.at("projectId"), info.at("threadId"));
      info["canReattach"] = info["mode"] != "cli" || it == runtimes_.end() ||
                            (it->second->epoch == 0 && (it->second->pending_epoch == 0 ||
                                                        it->second->pending_expires <= now()));
      done(info, nullptr);
      return;
    }
    if (action == "approvals" || action == "answer") {
      const auto s = store_.get(d.at("sessionId"));
      if (s["mode"] != d.at("mode"))
        throw Error("FORBIDDEN", "Wrong credential for session mode");
      auto rt = runtimes_.find(s.at("id"));
      if (action == "answer") {
        auto command = web_command({{"action", "approval"},
                                    {"requestId", d.at("requestId")},
                                    {"approvalId", d.at("approvalId")},
                                    {"runtimeId", d.at("runtimeId")},
                                    {"approvalVersion", d.at("approvalVersion")},
                                    {"allow", d.at("allow")}});
        command["internal"] = true;
        external_answer(s.at("id"), command, done);
        return;
      }
      Json pending = Json::array();
      if (rt != runtimes_.end())
        for (auto &[key, approval] : rt->second->approvals)
          pending.push_back({{"approvalId", key},
                             {"runtimeId", rt->second->runtime_id},
                             {"approvalVersion", approval.version},
                             {"method", approval.rpc.at("method")},
                             {"params", redact(approval.rpc.value("params", Json::object()))},
                             {"submitted", approval.submitted},
                             {"unsupported", approval.unsupported}});
      done({{"forwarding", s.value("approvalForwarding", false)}, {"data", pending}}, nullptr);
      return;
    }
    if (action == "queue") {
      auto s = store_.get(d.at("sessionId"));
      if (s["mode"] != d.at("mode"))
        throw Error("FORBIDDEN", "Wrong credential for session mode");
      auto command = web_command(
          {{"action", "prompt"}, {"requestId", d.at("requestId")}, {"text", d.at("text")}});
      command["internal"] = true;
      queue_external(s.at("id"), command, "operation:" + operation_key, done);
      return;
    }
    if (action == "stop") {
      stop(d.at("sessionId"), true);
      done(store_.get(d.at("sessionId")), nullptr);
      return;
    }
    if (action == "attach") {
      auto s = store_.get(d.at("sessionId"));
      auto it = runtimes_.find(s["id"]);
      if (it == runtimes_.end() || s["state"] != "ready")
        throw Error("SESSION_CLOSED", "Session is not running");
      auto r = it->second;
      if (d.value("expires", now() + 1) <= now())
        throw Error("ATTACH_EXPIRED", "Attach deadline expired");
      if (s["mode"] == "cli" && r->epoch > 0 &&
          (r->cli_delivery_stream.empty() ||
           d.value("deliveryResume", "") != r->cli_delivery_stream))
        throw Error("CLI_REATTACH_UNSUPPORTED", "End this CLI session and create a new one");
      // Preparation cannot grant business admission. A proof-bearing OPEN applies
      // the durable control epoch before this connection may dispatch commands.
      if (s["mode"] == "web" && d.contains("cwAccountId")) {
        s["cwAccountId"] = d.at("cwAccountId");
        store_.save(s);
      }
      r->pending_epoch = d.at("epoch");
      r->pending_expires = d.value("expires", now() + 15000);
      done({{"ok", true}}, nullptr);
      return;
    }
    if (action == "create" && managing_thread_)
      throw Error("RESULT_PENDING", "Thread management is in progress");
    if (action != "create")
      throw Error("UNSUPPORTED_ACTION", "Unknown control action");
    auto p = project(d.at("projectId"));
    if (d.at("mode") != "cli" && d.at("mode") != "web")
      throw Error("INVALID_REQUEST", "Invalid session mode");
    if (d.contains("threadId")) {
      const auto state = store_.thread_state(d.at("threadId"));
      if (store_.thread_pending(d.at("threadId")))
        throw Error("RESULT_PENDING", "Thread mutation is unconfirmed");
      if (!state.is_null() && (state.value("deleted", false) || state.value("archived", false)))
        throw Error(state.value("deleted", false) ? "SESSION_DELETED" : "THREAD_ARCHIVED",
                    "Thread must be available and unarchived before resuming");
      if ((d.at("mode") != "web" && !d.value("external", false)) || !d.at("threadId").is_string() ||
          !valid_id(d.at("threadId").get<std::string>()))
        throw Error("INVALID_REQUEST", "Invalid history thread");
      for (auto &o : store_.sessions(true))
        if (o.value("threadId", Json()) == d.at("threadId") &&
            (o["state"] == "ready" || o["state"] == "starting"))
          throw Error("SESSION_BUSY", "Thread already has an active session");
    }
    if (d.value("external", false) && !d.contains("threadId"))
      throw Error("INVALID_REQUEST", "External sessions require a threadId");
    Json s = {
        {"id", config_["hostId"].get<std::string>() + "~" + uuid()},
        {"projectId", d.at("projectId")},
        {"mode", d.at("mode")},
        {"sandbox", config_["sandbox"]},
        {"state", d.at("mode") == "cli" && !d.value("external", false) ? "ready" : "starting"},
        {"running", false},
        {"autoApproval", false},
        {"createdAt", now()}};
    if (s["mode"] == "web")
      s["cwAccountId"] = d.value("cwAccountId", "");
    if (d.contains("threadId"))
      s["threadId"] = d.at("threadId");
    if (!resumed_from.empty())
      s["resumedFrom"] = resumed_from;
    auto id = s["id"].get<std::string>();
    auto rt = std::make_shared<Runtime>();
    bool session_saved = false;
    try {
      rt->process = std::make_shared<CodexProcess>(
          io_, config_, p["path"], [this, id](Json m) { on_codex(id, m); },
          [this, id] { on_exit(id); });
      store_.operation_session(operation_key, s);
      session_saved = true;
      runtimes_[id] = rt;
      rt->process->start();
    } catch (const std::exception &error) {
      if (runtimes_.erase(id))
        rt->process->close();
      if (session_saved && error_data(error).value("code", "") != "BACKPRESSURE") {
        s["state"] = "failed";
        store_.save(s);
      }
      throw;
    }
    if (s["mode"] == "cli" && !d.value("external", false)) {
      done(s, nullptr);
      return;
    }
    rt->process->initialize([this, id, rt, d, done](Json, Json error) {
      if (!error.is_null()) {
        stop(id);
        done(nullptr, error);
        return;
      }
      auto s = store_.get(id);
      if (d.value("external", false)) {
        observe_external(id, rt, done);
        return;
      }
      auto launch = [this, id, rt, d, done](const std::string &cwd) {
        Json params = {{"cwd", cwd},
                       {"sandbox", config_["sandbox"]},
                       {"approvalPolicy", "on-request"},
                       {"approvalsReviewer", "user"}};
        if (d.contains("threadId")) {
          params["threadId"] = d.at("threadId");
          params["excludeTurns"] = true;
        } else
          params["historyMode"] = "paginated";
        rt->process->request(d.contains("threadId") ? "thread/resume" : "thread/start", params,
                             [this, id, rt, d, done](Json result, Json error) {
                               if (!error.is_null()) {
                                 if (d.contains("threadId") && active_writer_error(error)) {
                                   observe_external(id, rt, done);
                                   return;
                                 }
                                 stop(id);
                                 done(nullptr, error);
                                 return;
                               }
                               if (!result.contains("thread") || !result.at("thread").is_object() ||
                                   result.at("thread").value("historyMode", Json()) !=
                                       "paginated") {
                                 stop(id);
                                 done(nullptr, {{"code", "EXTERNAL_HISTORY_UNSUPPORTED"},
                                                {"message", "Paginated history is required"}});
                                 return;
                               }
                               auto current = store_.get(id);
                               current["threadId"] = result.at("thread").at("id");
                               current["historyMode"] = result.at("thread").at("historyMode");
                               store_.save(current);
                               if (d.contains("threadId")) {
                                 current["archiveDone"] = false;
                                 current["archiveCursor"] = nullptr;
                                 store_.save(current);
                                 load_archive(id, [this, id, done](Json, Json error) {
                                   if (!error.is_null()) {
                                     stop(id);
                                     done(nullptr, error);
                                     return;
                                   }
                                   auto current = store_.get(id);
                                   current["state"] = "ready";
                                   store_.save(current);
                                   done(current, nullptr);
                                 });
                               } else {
                                 current["state"] = "ready";
                                 store_.save(current);
                                 rt->fresh_empty_web = true;
                                 done(current, nullptr);
                               }
                             });
      };
      if (!d.contains("threadId")) {
        launch(project(s["projectId"])["path"]);
        return;
      }
      rt->process->request(
          "thread/read", {{"threadId", d.at("threadId")}, {"includeTurns", false}},
          [this, id, s, launch, done](Json result, Json error) {
            if (!error.is_null()) {
              stop(id);
              done(nullptr, error);
              return;
            }
            if (result.at("thread").value("id", "") != s.at("threadId") ||
                !project_conversation(result.at("thread"), project(s["projectId"])["path"])) {
              stop(id);
              done(nullptr,
                   {{"code", "FORBIDDEN"}, {"message", "Thread belongs to another project"}});
              return;
            }
            launch(result.at("thread").at("cwd"));
          });
    });
  }
  void external_history_failure(const std::string &id, Json error) {
    auto it = runtimes_.find(id);
    if (it == runtimes_.end() || stopped_)
      return;
    if (error.value("code", "") != "BACKPRESSURE" && it->second->observer_error != error.dump()) {
      try {
        const auto event = store_.observation_event(
            id, "warning",
            redact(Json{{"message", "External history refresh failed: " +
                                        error.value("message", "Read failed")}}));
        publish(id, event);
        it->second->observer_error = error.dump();
        return;
      } catch (const Error &failure) {
        if (failure.code != "BACKPRESSURE")
          throw;
        error = error_data(failure);
      }
    }
    if (error.value("code", "") == "BACKPRESSURE") {
      auto s = store_.get(id);
      if (!s.value("historySyncPending", false)) {
        s["historySyncPending"] = true;
        store_.save(s);
      }
    }
  }
  void observe_external(const std::string &id, std::shared_ptr<Runtime> rt, Completion done) {
    auto s = store_.get(id);
    s["external"] = true;
    s["queueEnabled"] =
        config_.value("externalSessions", Json::object()).value("allowQueue", false) &&
        config_["sandbox"] == "workspace-write";
    s["approvalConfigured"] = config_["externalSessions"].value("allowApprovals", false) &&
                              config_["sandbox"] == "workspace-write";
    s["approvalForwarding"] = false;
    s["externalStatus"] = "unknown";
    s["externalSeeded"] = false;
    store_.save(s);
    rt->reader = std::make_shared<ExternalThread>(
        io_, rt->process, s.at("threadId"), project(s["projectId"])["path"],
        [this, id](std::string turn, Json item, bool historical) {
          if (!runtimes_.count(id) || stopped_)
            return;
          const auto state = store_.get(id).value("state", "");
          if (state != "ready" && state != "starting")
            return;
          auto event = store_.external_item(id, turn, std::move(item), historical);
          if (!event.is_null())
            publish(id, event);
        },
        [this, id](Json metadata) {
          if (!runtimes_.count(id) || stopped_)
            return;
          auto s = store_.get(id);
          if (s["state"] != "ready" && s["state"] != "starting")
            return;
          if (metadata.contains("seed")) {
            if (s.value("historySyncPending", false)) {
              try {
                const auto event = store_.observation_event(
                    id, "externalState",
                    {{"running", s.value("running", false)},
                     {"externalStatus", s.value("externalStatus", "unknown")},
                     {"historySyncPending", false}});
                s.erase("historySyncPending");
                store_.save(s);
                publish(id, event);
              } catch (const Error &error) {
                if (error.code != "BACKPRESSURE")
                  throw;
                external_history_failure(id, error_data(error));
                return;
              }
            }
            runtimes_.at(id)->observer_error.clear();
            if (!s.value("externalSeeded", false) && metadata["seed"].value("seeded", false)) {
              s["externalSeeded"] = true;
              s["archiveCursor"] = metadata["seed"]["archiveCursor"];
              s["archiveDone"] = s["archiveCursor"].is_null();
              s["historyMode"] = metadata["seed"]["historyMode"];
              store_.save(s);
            }
          } else if (s.value("running", false) != metadata.value("running", false) ||
                     s.value("externalStatus", "unknown") !=
                         metadata.value("externalStatus", "unknown")) {
            s["running"] = metadata["running"];
            s["externalStatus"] = metadata["externalStatus"];
            const auto event = store_.observation_event(
                id, "externalState",
                {{"running", s["running"]}, {"externalStatus", s["externalStatus"]}});
            store_.save(s);
            publish(id, event);
          }
        },
        [this, id](Json error) { external_history_failure(id, std::move(error)); });
    rt->reader->bootstrap([this, id, done](Json result, Json error) {
      if (!runtimes_.count(id) || store_.get(id)["state"] != "starting") {
        done(nullptr, {{"code", "SESSION_CLOSED"}, {"message", "Reader closed during connection"}});
        return;
      }
      if (!error.is_null()) {
        stop(id);
        done(nullptr, error);
        return;
      }
      auto s = store_.get(id);
      s["state"] = "ready";
      s["archiveCursor"] = result["archiveCursor"];
      s["archiveDone"] = s["archiveCursor"].is_null();
      s["historyMode"] = result["historyMode"];
      s["externalSeeded"] = result["seeded"];
      store_.save(s);
      done(s, nullptr);
      if (s.value("approvalConfigured", false))
        start_external_approvals(id);
    });
  }
  void start_external_approvals(const std::string &id) {
    auto rt = runtimes_.at(id);
    const auto s = store_.get(id);
    rt->external_approvals = std::make_shared<ExternalApprovals>(
        io_, config_["externalSessions"], s.at("threadId"), project(s.at("projectId")).at("path"),
        [this, id](Json approval, std::shared_ptr<void> reservation) {
          auto it = runtimes_.find(id);
          if (it == runtimes_.end() || stopped_)
            return;
          if (approval.contains("context")) {
            const auto &context = approval.at("context");
            auto event = store_.external_item(id, context.at("turnId"), context.at("item"));
            if (!event.is_null())
              publish(id, event);
            return;
          }
          const auto key = approval.at("approvalId").get<std::string>();
          if (!remember_approval(
                  it->second, key,
                  {{"method", approval.at("method")}, {"params", approval.at("params")}},
                  approval.value("unsupported", false), std::move(reservation)))
            return;
          approval["runtimeId"] = it->second->runtime_id;
          approval["approvalVersion"] = it->second->approvals.at(key).version;
          emit(id, "approval", approval);
          auto_approve(id, key);
        },
        [this, id](Json resolved) {
          auto it = runtimes_.find(id);
          if (it == runtimes_.end() || stopped_)
            return;
          it->second->approvals.erase(resolved.at("approvalId"));
          resolved["external"] = true;
          emit(id, "approvalResolved", resolved);
        },
        [this, id](bool connected, std::string message) {
          auto it = runtimes_.find(id);
          if (it == runtimes_.end() || stopped_)
            return;
          auto s = store_.get(id);
          if (s["state"] != "ready")
            return;
          s["approvalForwarding"] = connected;
          store_.save(s);
          emit(id, "externalState",
               {{"running", s.value("running", false)},
                {"externalStatus", s.value("externalStatus", "unknown")},
                {"approvalForwarding", connected}});
          if (connected) {
            std::vector<std::string> pending;
            for (const auto &[key, approval] : it->second->approvals)
              pending.push_back(key);
            for (const auto &key : pending)
              auto_approve(id, key);
          }
          if (!connected) {
            for (auto &[key, approval] : it->second->approvals)
              emit(id, "approvalResolved",
                   {{"approvalId", key},
                    {"external", true},
                    {"message", "Approval connection lost; decision unconfirmed"}});
            it->second->approvals.clear();
            if (it->second->observer_error != message) {
              it->second->observer_error = message;
              emit(id, "warning",
                   {{"message",
                     message +
                         "; remote approvals unavailable; original client remains authoritative"}});
            }
          }
        },
        rt->resources);
    rt->external_approvals->start();
  }
  void validate_approval(const std::shared_ptr<Runtime> &rt, const Json &cmd) {
    auto found = rt->approvals.find(cmd.at("approvalId"));
    if (found == rt->approvals.end())
      throw Error("UNKNOWN_APPROVAL", "Approval expired or already answered");
    if (cmd.at("runtimeId") != rt->runtime_id || cmd.at("approvalVersion") != found->second.version)
      throw Error("STALE_APPROVAL", "Approval belongs to another runtime or request version");
  }
  void external_answer(const std::string &id, const Json &cmd, Completion done) {
    const auto s = store_.get(id);
    auto runtime = runtimes_.find(id);
    if (!s.value("external", false) || runtime == runtimes_.end() ||
        !runtime->second->external_approvals || !s.value("approvalForwarding", false) ||
        s["state"] != "ready")
      throw Error("APPROVAL_UNAVAILABLE", "No connection to original approval server");
    try {
      validate_approval(runtime->second, cmd);
      auto result =
          runtime->second->external_approvals->answer(cmd.at("approvalId"), cmd.at("allow"));
      auto approval = runtime->second->approvals.find(cmd.at("approvalId"));
      if (approval != runtime->second->approvals.end())
        approval->second.submitted = true;
      emit(id, "approvalSubmitted", {{"approvalId", cmd.at("approvalId")}});
      done(result, nullptr);
    } catch (const std::exception &error) {
      auto value = error_data(error);
      done(nullptr, value);
    }
  }
  void queue_external(const std::string &id, const Json &cmd, const std::string &reservation,
                      Completion done, int64_t evidence_bytes = 0) {
    auto s = store_.get(id);
    auto it = runtimes_.find(id);
    if (!s.value("external", false) || it == runtimes_.end() || !it->second->reader ||
        s["state"] != "ready")
      throw Error("SESSION_CLOSED", "An active external reader is required");
    if (!config_.value("externalSessions", Json::object()).value("allowQueue", false) ||
        config_["sandbox"] != "workspace-write")
      throw Error("EXTERNAL_QUEUE_DISABLED",
                  "Enable externalSessions.allowQueue on a workspace-write Agent to queue input; "
                  "the original client controls execution and approvals");
    auto reader = it->second->reader;
    auto complete = [this, cmd, id, reservation, done](Json result, Json error) {
      if (!error.is_null()) {
        done(nullptr, error);
        if (error.value("code", "") != "RESULT_UNKNOWN")
          store_.history_release(id, reservation);
        return;
      }
      Json queued = {
          {"state", "queued"},
          {"queueId", result.at("queuedSubmission").at("id")},
          {"clientUserMessageId", result.at("queuedSubmission").at("clientUserMessageId")}};
      flush_events();
      const auto event = store_.history_queue_accept(
          id, reservation,
          redact(Json{{"requestId", cmd.at("requestId")},
                      {"queueId", queued["queueId"]},
                      {"text", cmd.at("text")},
                      {"message", "Message queued for the original Codex client"}}));
      publish(id, event);
      done(queued, nullptr);
    };
    const auto encoded = cmd.dump().size();
    if (encoded > max_frame)
      throw Error("MESSAGE_TOO_LARGE", "Queue input exceeds history admission bound");
    const auto client_id = queue_submission_id(store_.delivery_instance(), id, reservation);
    reader->enqueue(
        cmd.at("text"), client_id,
        [this, id, reservation, encoded, evidence_bytes] {
          store_.history_reserve(id, 64 * 1024 + static_cast<int64_t>(encoded) * 4 + evidence_bytes,
                                 16, reservation);
        },
        [reader, client_id, text = cmd.at("text").get<std::string>(), complete](Json result,
                                                                                Json error) {
          if (error.is_null() || error.value("code", "") != "RESULT_UNKNOWN") {
            complete(result, error);
            return;
          }
          // Read-only reconciliation, never a second queue/add. A failed or
          // incomplete lookup cannot turn a sent request into a known refusal.
          reader->find_queued(client_id, text, [complete, error](Json found, Json lookup_error) {
            complete(found, lookup_error.is_null() ? Json() : error);
          });
        });
  }
  void read_archive(const std::string &id, std::shared_ptr<CodexProcess> process, bool temporary,
                    int remaining, Completion done) {
    auto s = store_.get(id);
    if (s.value("historyMode", Json()) != "paginated") {
      archive_loading_.erase(id);
      if (temporary)
        process->close();
      done(nullptr,
           {{"code", "EXTERNAL_HISTORY_UNSUPPORTED"}, {"message", "Unsupported history mode"}});
      return;
    }
    Json params = {{"threadId", s.at("threadId")},
                   {"cursor", s.value("archiveCursor", Json())},
                   {"sortDirection", "desc"},
                   {"limit", 1}};
    process->request("thread/items/list", params,
                     [this, id, process, temporary, remaining, done](Json result, Json error) {
                       if (!error.is_null()) {
                         archive_loading_.erase(id);
                         if (temporary)
                           process->close();
                         done(nullptr, error);
                         return;
                       }
                       try {
                         Json events = Json::array(), entries = Json::array();
                         entries = result.value("data", Json::array());
                         const bool external = store_.get(id).value("external", false);
                         for (auto &entry : entries) {
                           if (external) {
                             auto event = store_.external_item(id, entry.at("turnId"),
                                                               entry.at("item"), true);
                             if (!event.is_null())
                               publish(id, event);
                             continue;
                           }
                           auto item = entry.at("item");
                           auto type = item.value("type", "");
                           auto turn = entry.value("turnId", "");
                           if (type == "userMessage") {
                             std::string text;
                             for (auto &content : item.value("content", Json::array()))
                               if (content.value("type", "") == "text")
                                 text += content.value("text", "");
                             events.push_back({{"type", "user"}, {"data", {{"text", text}}}});
                           } else if (type == "agentMessage")
                             events.push_back({{"type", "item/agentMessage/delta"},
                                               {"data",
                                                {{"itemId", item.value("id", "")},
                                                 {"turnId", turn},
                                                 {"delta", item.value("text", "")}}}});
                           else
                             events.push_back({{"type", "item/completed"},
                                               {"data", {{"item", item}, {"turnId", turn}}}});
                         }
                         auto cursor = result.value("nextCursor", Json());
                         if (external) {
                           auto current = store_.get(id);
                           current["archiveCursor"] = cursor;
                           current["archiveDone"] = cursor.is_null();
                           store_.save(current);
                         } else
                           store_.archive_page(id, events, cursor);
                         if (!cursor.is_null() && remaining > 1) {
                           read_archive(id, process, temporary, remaining - 1, done);
                           return;
                         }
                       } catch (const std::exception &failure) {
                         archive_loading_.erase(id);
                         if (temporary)
                           process->close();
                         done(nullptr, error_data(failure));
                         return;
                       }
                       archive_loading_.erase(id);
                       if (temporary)
                         process->close();
                       done(nullptr, nullptr);
                     });
  }
  void recover_queue_promise() {
    if (stopped_ || history_readers_ || !archive_loading_.empty())
      return;
    const bool command = queue_recovery_web_;
    queue_recovery_web_ = !queue_recovery_web_;
    const auto candidate =
        command ? store_.command_queue_candidate() : store_.operation_queue_candidate();
    if (candidate.is_null()) {
      prepare_history_source();
      return;
    }
    try {
      const std::string cwd = project(candidate.at("projectId")).at("path");
      auto process = std::make_shared<CodexProcess>(
          io_, config_, cwd, [](Json) {}, [] {}, CodexProcessRole::reader);
      auto reader = std::make_shared<ExternalThread>(
          io_, process, candidate.at("threadId"), cwd, [](std::string, Json, bool) {}, [](Json) {},
          [](Json) {});
      auto finished = std::make_shared<bool>(false);
      auto complete = [this, candidate, command, process, reader, finished](Json result,
                                                                            Json error) {
        if (*finished)
          return;
        *finished = true;
        reader->close();
        process->close();
        --history_readers_;
        if (stopped_)
          return;
        try {
          if (error.is_null()) {
            const auto event =
                command
                    ? store_.command_queue_reconcile(candidate, result.at("queuedSubmission"))
                    : store_.operation_queue_reconcile(candidate, result.at("queuedSubmission"));
            publish(candidate.at("session"), event);
          }
        } catch (const std::exception &) {
          // Failure retains the promise and immutable original result. This path
          // never dispatches queue/add or assumes absence proves non-execution.
        }
        prepare_history_source();
      };
      ++history_readers_;
      try {
        process->start();
        process->initialize([this, candidate, reader, complete](Json, Json error) {
          if (!error.is_null()) {
            complete(nullptr, error);
            return;
          }
          const auto client_id = queue_submission_id(
              store_.delivery_instance(), candidate.at("session"), candidate.at("owner"));
          reader->find_queued(client_id, nullptr, complete);
        });
      } catch (const std::exception &error) {
        complete(nullptr, error_data(error));
      }
    } catch (const std::exception &) {
      prepare_history_source();
    }
  }
  void prepare_history_source(int remaining = 8) {
    if (stopped_ || !remaining || history_readers_ || !archive_loading_.empty())
      return;
    Json candidate;
    // Rotate through live producers and leave every fourth slot for the
    // existing idle cache. Each scan and each read is independently bounded.
    if (!runtimes_.empty() && remaining % 4 != 1) {
      auto it = runtimes_.upper_bound(last_source_runtime_);
      if (it == runtimes_.end())
        it = runtimes_.begin();
      last_source_runtime_ = it->first;
      candidate = store_.runtime_source_candidate(it->first, it->second->source_cursor);
    }
    if (candidate.is_null())
      candidate = store_.history_source_candidate();
    if (candidate.is_null()) {
      asio::post(io_, [this, remaining] { prepare_history_source(remaining - 1); });
      return;
    }
    const std::string id = candidate.at("session");
    std::string cwd;
    std::filesystem::path home;
    try {
      cwd = project(candidate.at("projectId")).at("path");
      home = history_source_home(cwd);
    } catch (const std::exception &) {
      ++history_prepare_skipped_;
      asio::post(io_, [this, remaining] { prepare_history_source(remaining - 1); });
      return;
    }
    std::shared_ptr<CodexProcess> process;
    try {
      process = std::make_shared<CodexProcess>(
          io_, config_, cwd, [](Json) {}, [] {}, CodexProcessRole::reader);
    } catch (const Error &error) {
      if (error.code != "BACKPRESSURE")
        throw;
      // Live external sessions share this process budget. Optional cache preparation
      // must yield to them instead of letting capacity refusal stop the Agent.
      ++history_prepare_skipped_;
      return;
    }
    auto finished = std::make_shared<bool>(false);
    auto complete = [this, id, candidate, process, finished, remaining](Json source, Json error) {
      if (*finished)
        return;
      *finished = true;
      --history_readers_;
      process->close();
      if (stopped_)
        return;
      try {
        if (!error.is_null())
          throw Error(error.value("code", "CONTENT_UNAVAILABLE"), "Source preparation failed");
        if (candidate.value("replaceBody", false))
          source_bytes_saved_ +=
              store_.replace_history_body(candidate, source.at("origin"), source.at("entry"));
        else {
          store_.history_source_register(id, candidate.at("seq"), source.at("origin"),
                                         source.at("entry"), candidate);
          store_.history_cache_compact({{"session", id},
                                        {"seq", candidate.at("seq")},
                                        {"origin", source.at("origin")},
                                        {"entry", source.at("entry")}});
        }
        ++history_prepared_;
      } catch (const std::exception &) {
        // Optional recovery metadata never authorizes retrying a business RPC.
        // Storage failures retain the Store's normal fail-closed callback.
        ++history_prepare_skipped_;
      }
      asio::post(io_, [this, remaining] { prepare_history_source(remaining - 1); });
    };
    ++history_readers_;
    try {
      process->start();
      process->initialize([this, candidate, process, cwd, home, complete](Json, Json error) {
        if (!error.is_null()) {
          complete(nullptr, error);
          return;
        }
        try {
          read_history_source(process, home, candidate.at("threadId"), cwd, candidate.at("turnId"),
                              candidate.at("itemId"),
                              config_.at("historyStorage").at("readPageMaxBytes"), complete,
                              candidate.at("origin"));
        } catch (const std::exception &failure) {
          complete(nullptr, error_data(failure));
        }
      });
    } catch (const std::exception &failure) {
      complete(nullptr, error_data(failure));
    }
  }
  void read_history_content(const std::string &id, const Json &query, Completion done) {
    const auto offset = query.value("offset", int64_t(0));
    try {
      auto result =
          query.contains("reference")
              ? store_.history_content(id, query.at("reference"), offset, query.value("owner", ""))
              : store_.content(id, query.at("seq"), offset, query.value("revision", int64_t(-1)),
                               query.value("toolRecord", false));
      done(result, nullptr);
      return;
    } catch (const Error &error) {
      if (error.code != "CONTENT_UNAVAILABLE")
        throw;
    }
    if (offset < 0)
      throw Error("INVALID_REQUEST", "Invalid content offset");
    const auto plan = store_.history_source_plan(
        id, query.at("seq"), query.value("reference", Json()), query.value("owner", ""));
    const auto reference = plan.at("reference");
    if ((query.contains("reference") && query.at("reference") != reference) ||
        (query.contains("revision") && query.at("revision") != reference.at("revision")))
      throw Error("CONTENT_UNAVAILABLE", "Original history reference is no longer available");
    const auto policy = config_.at("historyStorage");
    if (history_readers_ >= policy.at("readConcurrency").get<size_t>())
      throw Error("BACKPRESSURE", "History recovery reader capacity exhausted");
    const auto state = store_.get(id);
    const std::string cwd = project(state.at("projectId")).at("path");
    const auto home = history_source_home(cwd);
    auto process = std::make_shared<CodexProcess>(
        io_, config_, cwd, [](Json) {}, [] {}, CodexProcessRole::reader);
    auto finished = std::make_shared<bool>(false);
    auto complete = [this, process, done, finished](Json result, Json error) {
      if (*finished)
        return;
      *finished = true;
      --history_readers_;
      process->close();
      done(result, error);
    };
    ++history_readers_;
    try {
      process->start();
      process->initialize([this, id, plan, reference, offset, process, home, cwd, policy,
                           owner = query.value("owner", ""),
                           tool = query.value("toolRecord", false), complete](Json, Json error) {
        if (!error.is_null()) {
          complete(nullptr, error);
          return;
        }
        try {
          read_history_source(
              process, home, plan.at("threadId"), cwd, plan.at("turnId"), plan.at("itemId"),
              policy.at("readPageMaxBytes"),
              [this, id, reference, offset, complete, owner, tool](Json source, Json error) {
                if (!error.is_null()) {
                  complete(nullptr, error);
                  return;
                }
                Json page;
                try {
                  page = store_.history_recovered_content(id, reference, source.at("origin"),
                                                          source.at("entry"), offset, owner, tool);
                } catch (const std::exception &failure) {
                  complete(nullptr, error_data(failure));
                  return;
                }
                complete(page, nullptr);
              },
              plan.at("origin"));
        } catch (const std::exception &failure) {
          complete(nullptr, error_data(failure));
        }
      });
    } catch (const std::exception &failure) {
      complete(nullptr, error_data(failure));
    }
  }
  void load_archive(const std::string &id, Completion done) {
    auto s = store_.get(id);
    if (archive_loading_.count(id))
      throw Error("BACKPRESSURE", "Archive page is already loading");
    auto existing = runtimes_.find(id);
    // Closed sessions can still fetch uncached archive pages after Agent restart.
    const bool temporary = existing == runtimes_.end() || s.value("state", "") == "closing" ||
                           s.value("state", "") == "closed" || s.value("state", "") == "failed";
    auto process = temporary ? std::make_shared<CodexProcess>(
                                   io_, config_, project(s["projectId"])["path"], [](Json) {},
                                   [] {}, CodexProcessRole::reader)
                             : existing->second->process;
    archive_loading_.insert(id);
    auto read = [this, id, process, temporary, done]() {
      auto s = store_.get(id);
      read_history_thread(process, s.at("threadId"), project(s.at("projectId")).at("path"),
                          [this, id, process, temporary, done](Json, Json error) {
                            try {
                              if (!error.is_null())
                                throw Error(error.at("code"), error.at("message"));
                              read_archive(id, process, temporary, 10, done);
                            } catch (const std::exception &error) {
                              archive_loading_.erase(id);
                              if (temporary)
                                process->close();
                              done(nullptr, error_data(error));
                            }
                          });
    };
    if (temporary) {
      try {
        process->start();
      } catch (...) {
        archive_loading_.erase(id);
        process->close();
        throw;
      }
      process->initialize([this, id, process, read, done](Json, Json error) {
        if (!error.is_null()) {
          archive_loading_.erase(id);
          process->close();
          done(nullptr, error);
        } else
          read();
      });
    } else
      read();
  }
  void check_busy(const Json &s) {
    if (terminals_.busy(s.at("projectId")))
      throw Error("PROJECT_BUSY", "Close project terminal before executing an assistant task");
  }
  void flush_rpc_output(const std::string &id, const std::shared_ptr<Runtime> &runtime) {
    if (!runtime->rpc_delivery)
      return;
    const auto stream = "rpc-output:" + id;
    const auto state = store_.output_state(stream);
    runtime->rpc_sent = std::max(runtime->rpc_sent, state.at("acked").get<int64_t>());
    for (const auto &frame : store_.output_page(stream, runtime->rpc_sent)) {
      if (frame.at("seq").get<int64_t>() > runtime->rpc_credit ||
          frame.at("end").get<int64_t>() > runtime->rpc_byte_credit)
        break;
      store_.output_publish(stream, frame.at("seq"));
      send({{"type", "rpc"},
            {"sessionId", id},
            {"epoch", runtime->epoch},
            {"payload",
             {{"type", "delivery-data"},
              {"seq", frame.at("seq")},
              {"end", frame.at("end")},
              {"body", frame.at("body")}}}});
      runtime->rpc_sent = frame.at("seq");
    }
  }
  void rpc(const std::string &id, const Json &raw) {
    auto m = redact(raw);
    auto it = runtimes_.find(id);
    if (it != runtimes_.end() && !it->second->immediate_delivery.is_null()) {
      delivery_reply(id, it->second->immediate_delivery, m);
      return;
    }
    if (it != runtimes_.end() && m.contains("id") && !m.contains("method")) {
      auto found = it->second->deliveries.find("rpc:" + m.at("id").dump());
      if (found != it->second->deliveries.end()) {
        auto context = found->second;
        it->second->deliveries.erase(found);
        delivery_reply(id, context, m);
        return;
      }
    }
    if (Json(m.dump()).dump().size() > max_frame - 4096) {
      emit(id, "largeRpc", m);
      if (m.contains("id") && !m.contains("method"))
        m = {{"id", m["id"]},
             {"error",
              {{"code", -32000},
               {"message", "Large result is available through coc-client history content reads"}}}};
      else
        return; // Full content remains in the Agent journal and read-only history stream.
    }
    if (it != runtimes_.end()) {
      try {
        store_.output_append("rpc-output:" + id, m);
      } catch (const Error &error) {
        if (error.code == "BACKPRESSURE") {
          auto session = store_.get(id);
          session["outputError"] = {
              {"code", "BACKPRESSURE"},
              {"message", "Durable output is full; the Codex runtime was stopped"}};
          store_.save(session);
          // Stop producing. Previously journaled and acknowledged output stays intact.
          it->second->process->close();
        }
        throw;
      }
      flush_rpc_output(id, it->second);
      return;
    }
  }
  void cli(const std::string &id, const Json &m) {
    auto s = store_.get(id);
    auto rt = runtimes_.at(id);
    try {
      if (s["mode"] != "cli" || s.value("external", false))
        throw Error("FORBIDDEN", "External readers use history and queue commands");
      if (!m.is_object())
        throw Error("INVALID_REQUEST", "Invalid RPC");
      if (m.contains("id"))
        rpc_key(m.at("id"));
      if (!m.contains("method")) {
        auto key = m.at("id").dump();
        if (!rt->approvals.count(key))
          throw Error("UNKNOWN_APPROVAL", "No matching server request");
        if (!m.contains("coc") || !m.at("coc").contains("approval"))
          throw Error("STALE_APPROVAL", "Approval reply requires its original runtime proof");
        const auto &proof = m.at("coc").at("approval");
        const auto &pending = rt->approvals.at(key);
        if (proof.at("instance") != store_.delivery_instance() ||
            proof.at("runtimeId") != rt->runtime_id ||
            proof.at("approvalVersion") != pending.version ||
            proof.at("requestId") != pending.rpc.at("id"))
          throw Error("STALE_APPROVAL", "Reply does not match the original runtime and approval");
        auto reply = m;
        reply.erase("coc");
        rt->process->send(reply);
        rt->approvals.erase(key);
        return;
      }
      if (m.at("method") == "coc/cancel") {
        const auto target = command_target(m.at("params").at("target"));
        auto original = target;
        original.erase("turnId");
        auto active = s.value("activeTask", Json::object());
        const auto turn = active.value("turnId", "");
        active.erase("turnId");
        if (s.value("running", false) && original == active) {
          if ((turn.empty() && target.contains("turnId")) ||
              (!turn.empty() && target.value("turnId", "") != turn))
            throw Error("TARGET_NOT_FOUND", "Cancellation must name the original active turn");
          store_.delivery_cancel(id, target);
          if (turn.empty())
            rt->interrupt_target = original;
          else
            rt->process->request("turn/interrupt",
                                 {{"threadId", s.at("threadId")}, {"turnId", turn}},
                                 [](Json, Json) {});
        } else {
          const auto result = store_.delivery_cancel(id, target);
          if (result.at("state") == "started")
            throw Error("TARGET_NOT_ACTIVE", "The original task cannot be matched to this runtime");
        }
        return;
      }
      auto business = m;
      business.erase("coc");
      auto guarded = guard_cli(business, project(s["projectId"])["path"], config_["sandbox"],
                               s.value("threadId", ""));
      auto method = m.at("method").get<std::string>();
      if (method == "turn/interrupt") {
        if (!m.contains("coc") || !m.at("coc").contains("target"))
          throw Error("TARGET_NOT_FOUND", "An interruption requires the original task identity");
        const auto target = command_target(m.at("coc").at("target"));
        const auto active = s.value("activeTask", Json::object());
        if (target != active || !s.value("running", false) || !s.contains("turnId") ||
            target.value("turnId", "") != s.at("turnId") ||
            guarded.at("params").at("turnId") != s.at("turnId"))
          throw Error("TARGET_NOT_FOUND",
                      "The interruption does not match this runtime's original task and turn");
      }
      if (method == "thread/start" && rt->submitted)
        throw Error("UNSUPPORTED_ACTION", "One thread per CLI session");
      if (method == "thread/list" || method == "thread/loaded/list") {
        Json result = method == "thread/list"
                          ? Json{{"data", Json::array()}, {"nextCursor", nullptr}}
                          : Json{{"data", s.contains("threadId") ? Json::array({s["threadId"]})
                                                                 : Json::array()}};
        rpc(id, {{"id", m.at("id")}, {"result", result}});
        return;
      }
      if (method == "turn/steer" &&
          (!s.value("running", false) || !s.contains("turnId") ||
           guarded.at("params").value("expectedTurnId", "") != s.at("turnId")))
        throw Error("TARGET_NOT_FOUND", "Steering must name the original active turn");
      if (method == "turn/start") {
        if (s.value("running", false))
          throw Error("TURN_BUSY", "A turn is already running");
        check_busy(s);
      }
      auto before_send = [this, id, rt, m, guarded, method]() {
        if (method == "turn/interrupt")
          store_.delivery_cancel(id, command_target(m.at("coc").at("target")));
        if (method == "turn/start" || method == "turn/steer") {
          std::string text;
          for (auto &input : guarded.at("params").value("input", Json::array()))
            text += input.value("text", "");
          Json task;
          const auto context = rt->deliveries.find("rpc:" + m.at("id").dump());
          if (context != rt->deliveries.end())
            task = store_.delivery_target(context->second.at("stream"), context->second.at("seq"));
          flush_events();
          const auto event = store_.history_turn_admit(
              id, guarded.at("params"), redact(Json{{"text", text}}), task, method == "turn/start");
          if (method == "turn/start")
            rt->submitted = true;
          publish(id, event);
        }
      };
      if (!m.contains("id")) {
        // Only initialized is a supported client notification. Writes require a
        // response identity so they can own a pending slot and a durable result.
        if (method != "initialized")
          throw Error("INVALID_REQUEST", "RPC requests require an ID");
        rt->process->send(guarded);
        return;
      }
      const auto client_id = m.at("id");
      const auto key = client_id.dump();
      if (rt->requests.count(key))
        throw Error("IDEMPOTENCY_CONFLICT", "RPC ID is already pending");
      rt->requests[key] = method;
      rt->process->request(
          method, guarded.value("params", Json::object()),
          [this, id, rt, client_id, key, method](Json result, Json error) {
            rt->requests.erase(key);
            if (!runtimes_.count(id) || runtimes_.at(id) != rt)
              return;
            auto current = store_.get(id);
            if (method == "thread/start" && error.is_null() && result.contains("thread")) {
              current["threadId"] = result.at("thread").at("id");
              store_.save(current);
            }
            if (method == "turn/start" && !error.is_null() &&
                error.value("code", "") != "RESULT_UNKNOWN") {
              current["running"] = false;
              store_.save(current);
            }
            if (error.is_null())
              rpc(id, {{"id", client_id}, {"result", result}});
            else
              rpc(id, {{"id", client_id},
                       {"error", error.value("rpc", Json{{"code", -32001},
                                                         {"message", error.at("message")},
                                                         {"data", error}})}});
          },
          before_send);
    } catch (const std::exception &e) {
      rpc(id,
          {{"id", m.is_object() ? m.value("id", Json()) : Json()},
           {"error",
            {{"code", -32001}, {"message", error_data(e)["message"]}, {"data", error_data(e)}}}});
    }
  }
  void on_codex(const std::string &id, const Json &m) {
    auto it = runtimes_.find(id);
    if (it == runtimes_.end())
      return;
    auto rt = it->second;
    auto s = store_.get(id);
    auto method = m.value("method", "");
    if (s.value("external", false)) {
      if (!method.empty() && m.contains("id"))
        rt->process->send(
            {{"id", m["id"]},
             {"error",
              {{"code", -32601}, {"message", "External reader does not handle approvals"}}}});
      return;
    }
    // Codex also emits notifications for spawned agent threads on this process.
    // Their turns must never replace or complete the owning session's turn.
    const auto params = m.value("params", Json::object());
    if (params.contains("threadId") && s.contains("threadId") &&
        params.at("threadId") != s.at("threadId")) {
      if (s["mode"] == "web" && method == "mcpServer/elicitation/request" && m.contains("id"))
        rt->process->send(
            {{"id", m.at("id")},
             {"error", {{"code", -32601}, {"message", "MCP approval is outside this CW thread"}}}});
      return;
    }
    if (method == "thread/tokenUsage/updated" && params.contains("tokenUsage") &&
        params.value("threadId", "") == s.value("threadId", "") &&
        params.at("tokenUsage").is_object() &&
        params.at("tokenUsage").value("last", Json()).is_object()) {
      const auto &usage = params.at("tokenUsage");
      const auto used = usage.value("last", Json::object()).value("totalTokens", Json());
      const auto window = usage.value("modelContextWindow", Json());
      const auto valid_count = [](const Json &v, int64_t minimum) {
        return v.is_number_integer() && v >= minimum && v <= 9007199254740991LL;
      };
      if (valid_count(used, 0) && (window.is_null() || valid_count(window, 1))) {
        s["contextUsage"] = {{"usedTokens", used}, {"contextWindow", window}};
        store_.save(s);
      }
    }
    const bool completed_active_turn =
        method == "turn/completed" && s.contains("turnId") &&
        m.value("params", Json::object()).value("turn", Json::object()).value("id", "") ==
            s.at("turnId").get<std::string>();
    // A late terminal notification cannot retire another task, expose it to
    // idle maintenance, or tell clients that the active turn has finished.
    if (method == "turn/completed" && !completed_active_turn)
      return;
    if (s.contains("historyError"))
      return;
    if (s.value("running", false) || method == "turn/started") {
      int64_t bytes = 4 * static_cast<int64_t>(redact(m).dump().size()) + 32768;
      int64_t records = 8;
      const auto identity_bytes = [](const Json &data) {
        int64_t bytes = 0;
        for (const auto *key : {"turnId", "itemId"})
          if (data.contains(key) && data.at(key).is_string())
            bytes += static_cast<int64_t>(data.at(key).get_ref<const std::string &>().size());
        return bytes * 8;
      };
      bytes += identity_bytes(m.value("params", Json::object()));
      for (const auto &entry : buffered_events_)
        if (entry.at("session") == id) {
          bytes += 4 * static_cast<int64_t>(entry.dump().size()) + 32768 +
                   identity_bytes(entry.at("data"));
          records += 8;
        }
      try {
        store_.history_reserve_output(id, bytes, records);
      } catch (const Error &error) {
        if (error.code != "BACKPRESSURE")
          throw;
        const auto budget = store_.history_budget();
        Json usage = nullptr;
        for (const auto &row : budget.at("sessions"))
          if (row.at("session") == id)
            usage = row;
        std::cerr << Json{{"event", "history_backpressure"},
                          {"time", now()},
                          {"reason", error.what()},
                          {"usage", usage},
                          {"global", budget.at("global")},
                          {"requestedBytes", bytes},
                          {"requestedRecords", records},
                          {"sessionLimit", budget.at("sessionLimit")},
                          {"sessionRecordLimit", budget.at("sessionRecordLimit")},
                          {"globalLimit", budget.at("globalLimit")},
                          {"recordLimit", budget.at("recordLimit")}}
                         .dump()
                  << '\n';
        // No source-side pause contract is assumed. Preserve all admitted
        // buffered output and stop only this producer before accepting more.
        s["historyError"] = {
            {"code", "BACKPRESSURE"},
            {"message", "History capacity exhausted; task stopped. Some output was not saved."},
            {"incomplete", true}};
        store_.save(s);
        rt->process->close();
        return;
      }
    }
    if (method == "turn/started") {
      rt->fresh_empty_web = false;
      s["running"] = true;
      s["turnId"] = m.at("params").at("turn").at("id");
      if (s.contains("activeTask"))
        s["activeTask"]["turnId"] = s.at("turnId");
      store_.save(s);
      if (!rt->interrupt_target.is_null()) {
        auto target = rt->interrupt_target;
        rt->interrupt_target = nullptr;
        auto active = s.value("activeTask", Json::object());
        active.erase("turnId");
        if (target == active)
          rt->process->request(
              "turn/interrupt", {{"threadId", s.at("threadId")}, {"turnId", s.at("turnId")}},
              [this, id](Json, Json error) {
                if (error.is_null())
                  return;
                const auto queue = store_.get(id).value("promptQueue", Json::array());
                if (!queue.empty() && queue.front().at("state") == "stopping")
                  publish(id, store_.prompt_queue_state(id, queue.front().at("id"), "failed",
                                                        error.value("code", "ERROR")));
              });
      }
    }
    if (completed_active_turn) {
      // Requests from the finished turn cannot authorize work in the next queued turn.
      if (s.at("mode") == "web")
        rt->approvals.clear();
      s["running"] = false;
      s.erase("turnId");
      s.erase("approvalPending");
      store_.save(s);
    }
    if (s["mode"] == "web" && method == "serverRequest/resolved" && !m.contains("id") &&
        params.contains("requestId") && s.contains("threadId") &&
        params.value("threadId", Json()) == s.at("threadId")) {
      const auto key = rpc_key(params.at("requestId"));
      auto pending = rt->approvals.find(key);
      if (pending != rt->approvals.end() && is_mcp_tool_approval(pending->second.rpc)) {
        rt->approvals.erase(pending);
        if (rt->approvals.empty()) {
          s.erase("approvalPending");
          store_.save(s);
        }
        emit(id, "approvalResolved", {{"approvalId", key}});
      }
    }
    if (!method.empty() && m.contains("id")) {
      static const std::set<std::string> supported = {
          "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
          "item/permissions/requestApproval", "item/tool/requestUserInput",
          "mcpServer/elicitation/request"};
      const auto key = rpc_key(m.at("id"));
      const bool web_approval =
          method == "item/commandExecution/requestApproval" ||
          method == "item/fileChange/requestApproval" ||
          method == "item/permissions/requestApproval" ||
          (is_mcp_tool_approval(m) && s.contains("threadId") && s.contains("turnId") &&
           params.value("threadId", Json()) == s.at("threadId") &&
           params.value("turnId", Json()) == s.at("turnId"));
      if (!supported.count(method) || (s["mode"] == "web" && !web_approval)) {
        rt->process->send(
            {{"id", m["id"]},
             {"error",
              {{"code", -32601}, {"message", "Remote client does not support this request"}}}});
        if (s["mode"] == "web")
          emit(id, "warning",
               {{"message", "Unsupported interactive request was rejected: " + method}});
        return;
      }
      try {
        if (!remember_approval(rt, key, m))
          return;
      } catch (const Error &error) {
        if (error.code != "BACKPRESSURE")
          throw; // Ambiguous ID reuse closes the runtime; an old proof cannot answer new input.
        rt->process->send(
            {{"id", m.at("id")},
             {"error",
              {{"code", -32001}, {"message", error.what()}, {"data", error_data(error)}}}});
        emit(id, "warning", {{"message", "Approval resource limit reached; request rejected"}});
        return;
      }
      if (s["mode"] == "web") {
        s["approvalPending"] = true;
        store_.save(s);
        emit(id, "approval",
             {{"approvalId", key},
              {"runtimeId", rt->runtime_id},
              {"approvalVersion", rt->approvals.at(key).version},
              {"method", method},
              {"params", m.value("params", Json::object())}});
        auto_approve(id, key);
        return;
      }
    }
    if (s["mode"] == "cli") {
      if (!method.empty() && !m.contains("id"))
        emit(id, method, m.value("params", Json::object()));
      auto output = m;
      if (method == "turn/started" && s.contains("activeTask"))
        output["coc"] = {{"task", s.at("activeTask")}};
      if (m.contains("id") && m.contains("method") && rt->approvals.count(m.at("id").dump()))
        output["coc"]["approval"] = {
            {"instance", store_.delivery_instance()},
            {"runtimeId", rt->runtime_id},
            {"approvalVersion", rt->approvals.at(m.at("id").dump()).version},
            {"requestId", m.at("id")}};
      rpc(id, output);
    } else if (!method.empty()) {
      auto params = m.value("params", Json::object());
      if (method == "turn/started" && s.contains("activeTask"))
        params["activeTask"] = s.at("activeTask");
      emit(id, method, params);
    }
    // All final history and CC output above are durable before unused capacity
    // can be retired. An unrelated/late terminal event cannot refund a new turn.
    if (completed_active_turn)
      store_.history_release(id);
    if (completed_active_turn || method == "turn/started")
      schedule_prompt_queue(id);
  }
  void schedule_prompt_queue(const std::string &id) {
    asio::post(io_, [this, id] {
      const auto found = runtimes_.find(id);
      if (found == runtimes_.end())
        return;
      auto rt = found->second;
      auto s = store_.get(id);
      auto queue = s.value("promptQueue", Json::array());
      if (s["state"] != "ready" || s.value("external", false) || rt->queue_dispatching ||
          rt->busy || queue.empty())
        return;
      const bool steer = s.value("running", false);
      // Admission may precede turn/started. Never steer using an old turn ID.
      if (steer && (!s.contains("turnId") || queue.front()["state"] == "stopping"))
        return;
      auto entry = queue.front();
      if (entry["state"] == "stopping") {
        publish(id, store_.prompt_queue_state(id, entry.at("id"), "queued"));
        entry["state"] = "queued";
      }
      if (entry["state"] != "queued")
        return;
      const auto queue_id = entry.at("id").get<std::string>();
      try {
        if (!steer)
          check_busy(s);
        publish(id, store_.prompt_queue_state(id, queue_id, "starting"));
      } catch (const std::exception &error) {
        publish(id, store_.prompt_queue_state(id, queue_id, "failed",
                                              error_data(error).value("code", "ERROR")));
        return;
      }
      rt->queue_dispatching = true;
      Json params = {{"threadId", s.at("threadId")},
                     {"input", Json::array({{{"type", "text"},
                                             {"text", entry.at("text")},
                                             {"text_elements", Json::array()}}})}};
      if (steer)
        params["expectedTurnId"] = s.at("turnId");
      else if (entry.contains("model"))
        params["model"] = entry.at("model");
      rt->process->request(
          steer ? "turn/steer" : "turn/start", params,
          [this, id, rt, queue_id, steer](Json, Json error) {
            rt->queue_dispatching = false;
            auto current = store_.get(id);
            if (error.is_null()) {
              // Notifications own the active identity; delayed replies cannot
              // overwrite a successor's turn ID.
              publish(id, store_.prompt_queue_state(id, queue_id, ""));
              schedule_prompt_queue(id);
            } else {
              const auto code = error.value("code", "ERROR");
              if (!steer && code != "RESULT_UNKNOWN") {
                current["running"] = false;
                store_.save(current);
              }
              publish(id, store_.prompt_queue_state(
                              id, queue_id, code == "RESULT_UNKNOWN" ? "unknown" : "failed", code));
            }
          },
          [this, id, entry, params, steer] {
            flush_events();
            const auto event = store_.history_turn_admit(
                id, steer ? params : entry,
                redact(Json{{"text", entry.at("text")}, {"queueId", entry.at("id")}}),
                entry.at("task"), !steer);
            publish(id, event);
          });
    });
  }
  void drain(const std::string &id, std::shared_ptr<Runtime> rt) {
    if (rt->busy || rt->commands.empty() || !runtimes_.count(id) ||
        (endpoint_ && !endpoint_->can_dispatch(id, rt->epoch)))
      return;
    auto queued = std::move(rt->commands.front());
    rt->commands.pop_front();
    auto d = std::move(queued.frame);
    if (d.value("delivery", Json()).is_null() && d["epoch"] != rt->epoch) {
      drain(id, rt);
      return;
    }
    if (!d.value("delivery", Json()).is_null() &&
        !store_.delivery_start(d["delivery"]["stream"], d["delivery"]["seq"])) {
      const auto record = store_.delivery_record(d["delivery"]["stream"], d["delivery"]["seq"]);
      if (!record.is_null() && record.at("phase") == "finished") {
        rt->deliveries.erase(d.at("payload").value("requestId", ""));
        delivery_reply(id, d.at("delivery"), record.at("result"));
      }
      drain(id, rt);
      return;
    }
    rt->busy = true;
    auto raw = d["payload"];
    auto finish = [this, id, rt, raw, reservation = std::move(queued.reservation)](Json,
                                                                                   Json error) {
      if (!error.is_null())
        notice(id, {{"type", "error"},
                    {"requestId", raw.is_object() ? raw.value("requestId", Json()) : Json()},
                    {"error", error}});
      rt->busy = false;
      drain(id, rt);
      schedule_prompt_queue(id);
    };
    try {
      web(id, raw, finish);
    } catch (const std::exception &e) {
      finish(nullptr, error_data(e));
    }
  }
  void web(const std::string &id, const Json &raw, Completion done) {
    auto cmd = web_command(raw);
    auto s = store_.get(id);
    auto rt = runtimes_.at(id);
    if (s["mode"] != "web")
      throw Error("FORBIDDEN", "Not a web session");
    auto action = cmd.at("action").get<std::string>();
    if (action != "sync" && action != "models" &&
        !rt->deliveries.count(cmd.at("requestId").get<std::string>()))
      throw Error("UPGRADE_REQUIRED", "Writes require the delivery:2 command window");
    if (action == "sync") {
      auto replay = store_.replay(id, cmd["after"]);
      replay["type"] = "sync";
      replay["session"] = s;
      replay["approvals"] = Json::array();
      for (auto &[key, a] : rt->approvals)
        replay["approvals"].push_back({{"approvalId", key},
                                       {"runtimeId", rt->runtime_id},
                                       {"approvalVersion", a.version},
                                       {"method", a.rpc["method"]},
                                       {"params", redact(a.rpc.value("params", Json::object()))},
                                       {"submitted", a.submitted},
                                       {"unsupported", a.unsupported}});
      notice(id, replay);
      done(nullptr, nullptr);
      return;
    }
    if (action == "autoApproval") {
      if (s["state"] != "ready")
        throw Error("SESSION_CLOSED", "An active session is required");
      if (cmd.at("enabled") == true && s.value("external", false) &&
          (!config_["externalSessions"].value("allowApprovals", false) ||
           !s.value("approvalForwarding", false)))
        throw Error("APPROVAL_UNAVAILABLE", "Original approval forwarding is unavailable");
      s["autoApproval"] = cmd.at("enabled");
      store_.save(s);
      Json result = {{"autoApproval", s["autoApproval"]}};
      emit(id, "autoApprovalChanged", result);
      notice(id, {{"type", "ack"}, {"requestId", cmd["requestId"]}, {"result", result}});
      done(result, nullptr);
      if (s["autoApproval"] == true) {
        std::vector<std::string> pending;
        for (const auto &[approval, value] : rt->approvals)
          pending.push_back(approval);
        for (const auto &approval : pending)
          auto_approve(id, approval);
      }
      return;
    }
    if (action == "enqueue" || action == "queueCancel" || action == "queueRun") {
      if (action == "enqueue")
        rt->fresh_empty_web = false;
      const auto context = rt->deliveries.at(cmd.at("requestId").get<std::string>());
      const auto event = store_.prompt_queue_command(id, cmd, context);
      if (!event.is_null())
        publish(id, event);
      const auto record = store_.delivery_record(context.at("stream"), context.at("seq"));
      notice(id, record.at("result"));
      done(nullptr, nullptr);
      if (action == "queueRun" && s.value("running", false)) {
        const auto queue_id = cmd.at("queueId").get<std::string>();
        const auto stopped = [this, id, queue_id](Json, Json error) {
          if (error.is_null())
            return; // Wait for the actual terminal turn event.
          const auto current = store_.get(id).value("promptQueue", Json::array());
          for (const auto &entry : current)
            if (entry.at("id") == queue_id && entry.at("state") == "stopping") {
              publish(id, store_.prompt_queue_state(id, queue_id, "failed",
                                                    error.value("code", "ERROR")));
              break;
            }
        };
        if (s.contains("turnId"))
          rt->process->request("turn/interrupt",
                               {{"threadId", s.at("threadId")}, {"turnId", s.at("turnId")}},
                               stopped);
        else {
          auto target = s.at("activeTask");
          target.erase("turnId");
          rt->interrupt_target = target;
        }
      } else
        schedule_prompt_queue(id);
      return;
    }
    if (s.value("external", false)) {
      if (action == "approval") {
        external_answer(id, cmd, [this, id, cmd, done](Json result, Json error) {
          if (error.is_null())
            notice(id, {{"type", "ack"}, {"requestId", cmd["requestId"]}, {"result", result}});
          done(result, error);
        });
        return;
      }
      if (action != "prompt")
        throw Error("EXTERNAL_READ_ONLY",
                    "The original Codex client handles interruption and approvals");
      if (cmd.contains("model"))
        throw Error("EXTERNAL_READ_ONLY", "Switch models in the original Codex client");
      const auto context = rt->deliveries.at(cmd.at("requestId").get<std::string>());
      const auto reservation =
          "command:" +
          delivery_digest(Json::array({context.at("stream"), context.at("seq")}).dump());
      const auto evidence = store_.delivery_record(context.at("stream"), context.at("seq"));
      queue_external(
          id, cmd, reservation,
          [this, id, cmd, done](Json result, Json error) {
            if (error.is_null())
              notice(id, {{"type", "ack"}, {"requestId", cmd["requestId"]}, {"result", result}});
            done(result, error);
          },
          evidence.at("body").get_ref<const std::string &>().size());
      return;
    }
    if (action == "models") {
      Json params = {{"limit", 100}, {"includeHidden", false}};
      if (cmd.contains("cursor"))
        params["cursor"] = cmd["cursor"];
      rt->process->request("model/list", params, [this, id, cmd, done](Json result, Json error) {
        if (error.is_null())
          notice(id, {{"type", "ack"}, {"requestId", cmd["requestId"]}, {"result", result}});
        done(result, error);
      });
      return;
    }
    auto complete = [this, id, cmd, done](Json result, Json error) {
      if (error.is_null())
        notice(id, {{"type", "ack"}, {"requestId", cmd["requestId"]}, {"result", result}});
      done(result, error);
    };
    if (action == "prompt") {
      try {
        if (s["running"] == true || !s.value("promptQueue", Json::array()).empty())
          throw Error("TURN_BUSY", "A turn or queued message is already pending");
        check_busy(s);
      } catch (const std::exception &error) {
        complete(nullptr, error_data(error));
        return;
      }
      Json params = {{"threadId", s.at("threadId")},
                     {"input", Json::array({{{"type", "text"},
                                             {"text", cmd["text"]},
                                             {"text_elements", Json::array()}}})}};
      if (cmd.contains("model"))
        params["model"] = cmd["model"];
      auto user_event = std::make_shared<Json>();
      rt->fresh_empty_web = false;
      rt->process->request(
          "turn/start", params,
          [this, id, complete, user_event](Json result, Json error) {
            auto current = store_.get(id);
            if (error.is_null()) {
              auto turn = result.at("turn").at("id");
              if (current["running"] == true)
                current["turnId"] = turn;
              store_.save(current);
              complete({{"turnId", turn}, {"history", *user_event}}, nullptr);
            } else {
              if (error.value("code", "") != "RESULT_UNKNOWN") {
                current["running"] = false;
                store_.save(current);
              }
              complete(nullptr, error);
            }
          },
          [this, id, rt, cmd, user_event]() {
            Json task;
            const auto context = rt->deliveries.find(cmd.at("requestId").get<std::string>());
            if (context != rt->deliveries.end())
              task =
                  store_.delivery_target(context->second.at("stream"), context->second.at("seq"));
            flush_events();
            const auto event = store_.history_turn_admit(
                id, cmd, redact(Json{{"text", cmd["text"]}, {"requestId", cmd["requestId"]}}), task,
                true);
            *user_event = store_.history_reference(id, event.at("seq"));
            publish(id, event);
          });
      return;
    }
    if (action == "interrupt") {
      try {
        const auto target = command_target(cmd.at("target"));
        auto original = target;
        original.erase("turnId");
        auto active = s.value("activeTask", Json::object());
        active.erase("turnId");
        if (s.value("running", false) && original == active) {
          if ((s.contains("turnId") && target.value("turnId", "") != s.at("turnId")) ||
              (!s.contains("turnId") && target.contains("turnId")))
            throw Error("TARGET_NOT_FOUND", "Interruption must name the original active turn");
          if (original != rt->restart_task)
            store_.delivery_cancel(id, target);
          s["interruptRequested"] = true;
          store_.save(s);
          if (s.contains("turnId"))
            rt->process->request("turn/interrupt",
                                 {{"threadId", s.at("threadId")}, {"turnId", s.at("turnId")}},
                                 [complete](Json, Json error) {
                                   complete({{"state", "interrupt-submitted"}}, error);
                                 });
          else {
            rt->interrupt_target = original;
            complete({{"state", "interrupt-pending-turn"}}, nullptr);
          }
          return;
        }
        const auto cancelled = store_.delivery_cancel(id, target);
        discard_finished_commands(id, rt);
        if (cancelled.at("state") == "started")
          throw Error("TARGET_NOT_ACTIVE", "The original task cannot be matched to this runtime");
        complete({{"state", cancelled.at("state") == "pending-target" ? "cancel-pending-target"
                                                                      : "target-finished"},
                  {"target", target}},
                 nullptr);
      } catch (const std::exception &error) {
        complete(nullptr, error_data(error));
      }
      return;
    }
    if (action == "approval") {
      try {
        validate_approval(rt, cmd);
        answer(id, cmd["approvalId"], cmd["allow"]);
      } catch (const std::exception &error) {
        complete(nullptr, error_data(error));
        return;
      }
    }
    complete({{"ok", true}}, nullptr);
  }
  void answer(const std::string &id, const std::string &key, bool allow) {
    auto rt = runtimes_.at(id);
    auto it = rt->approvals.find(key);
    if (it == rt->approvals.end())
      throw Error("UNKNOWN_APPROVAL", "Approval expired or already answered");
    auto m = it->second.rpc;
    auto method = m.at("method");
    if (is_mcp_tool_approval(m) && store_.get(id)["mode"] == "web")
      rt->process->send({{"id", m.at("id")},
                         {"result",
                          {{"action", allow ? "accept" : "decline"},
                           {"content", allow ? Json::object() : Json()},
                           {"_meta", nullptr}}}});
    else if (method == "item/commandExecution/requestApproval" ||
             method == "item/fileChange/requestApproval" ||
             method == "item/permissions/requestApproval")
      rt->process->send({{"id", m["id"]}, {"result", approval_decision(m, allow)}});
    else
      rt->process->send(
          {{"id", m["id"]}, {"error", {{"code", -32000}, {"message", "Approval timed out"}}}});
    rt->approvals.erase(it);
    if (rt->approvals.empty()) {
      auto current = store_.get(id);
      current.erase("approvalPending");
      store_.save(current);
    }
    emit(id, "approvalResolved", {{"approvalId", key}, {"allow", allow}});
  }
  void auto_approve(const std::string &id, const std::string &key) {
    auto runtime = runtimes_.find(id);
    if (runtime == runtimes_.end())
      return;
    auto rt = runtime->second;
    const auto s = store_.get(id);
    auto approval = rt->approvals.find(key);
    if (s["state"] != "ready" || s["mode"] != "web" || !s.value("autoApproval", false) ||
        approval == rt->approvals.end() || approval->second.submitted ||
        approval->second.unsupported)
      return;
    const auto method = approval->second.rpc.value("method", "");
    if (method != "item/commandExecution/requestApproval" &&
        method != "item/fileChange/requestApproval" &&
        method != "item/permissions/requestApproval" &&
        (s.value("external", false) || !is_mcp_tool_approval(approval->second.rpc)))
      return;
    if (s.value("external", false) && !s.value("approvalForwarding", false))
      return;
    if (approval->second.auto_attempted)
      return;
    approval->second.auto_attempted = true;
    try {
      if (s.value("external", false)) {
        unsigned char hash[SHA256_DIGEST_LENGTH];
        const auto identity = rt->runtime_id + ":" + approval->second.version;
        SHA256(reinterpret_cast<const unsigned char *>(identity.data()), identity.size(), hash);
        std::string request = "auto-";
        for (auto byte : hash) {
          request += "0123456789abcdef"[byte >> 4];
          request += "0123456789abcdef"[byte & 15];
        }
        external_answer(id,
                        {{"action", "approval"},
                         {"requestId", request},
                         {"internal", true},
                         {"approvalId", key},
                         {"runtimeId", rt->runtime_id},
                         {"approvalVersion", approval->second.version},
                         {"allow", true}},
                        [](Json, Json) {});
      } else
        answer(id, key, true);
    } catch (const std::exception &error) {
      emit(id, "warning",
           {{"message", "Automatic approval unconfirmed; inspect the original request: " +
                            error_data(error).at("message").get<std::string>()}});
    }
  }
  void on_exit(const std::string &id) {
    if (!runtimes_.count(id))
      return;
    if (runtimes_.at(id)->reader)
      runtimes_.at(id)->reader->close();
    if (runtimes_.at(id)->external_approvals)
      runtimes_.at(id)->external_approvals->close();
    auto s = store_.get(id);
    if (s["state"] == "closing")
      s["state"] = "closed";
    else if (s["state"] != "closed")
      s["state"] = "failed";
    s["running"] = false;
    s["autoApproval"] = false;
    if (s.value("external", false))
      s["approvalForwarding"] = false;
    if (s.contains("promptQueue"))
      for (auto &entry : s["promptQueue"])
        if (entry["state"] == "starting" || entry["state"] == "stopping") {
          entry["state"] = "unknown";
          entry["error"] = "SESSION_CLOSED";
        }
    store_.save(s);
    if (s.contains("promptQueue"))
      emit(id, "promptQueueChanged", {{"queue", s.at("promptQueue")}});
    auto runtime = runtimes_.find(id);
    if (runtime != runtimes_.end()) {
      const auto pending = runtime->second->deliveries;
      runtime->second->deliveries.clear();
      for (const auto &[key, context] : pending) {
        (void)key;
        const auto record = store_.delivery_record(context.at("stream"), context.at("seq"));
        const bool started = !record.is_null() && record.at("phase") == "started";
        delivery_reply(id, context,
                       {{"error",
                         {{"code", started ? "RESULT_UNKNOWN" : "SESSION_CLOSED"},
                          {"message", started ? "Runtime exited after execution began"
                                              : "Runtime exited before command execution"}}}});
      }
    }
    store_.delivery_retire_session(id);
    flush_events();
    Json closed = {{"state", s["state"]}};
    if (s.contains("historyError")) {
      closed["error"] = s.at("historyError");
      closed["message"] = s.at("historyError").at("message");
    }
    publish(id, store_.history_runtime_close(id, closed));
    auto rt = runtimes_.at(id);
    // Preserve the session identity for replay and catalog cache invalidation.
    // Never issue a recursive Codex thread deletion for an empty CW runtime.
    if (rt->fresh_empty_web && s.at("state") == "closed" && rt->commands.empty() && !rt->busy &&
        !s.contains("activeTask") && s.value("promptQueue", Json::array()).empty()) {
      s["deleted"] = true;
      s.erase("endpointLease");
      store_.save(s);
    }
    rt->commands.clear();
    rt->approvals.clear();
    rt->result_routes.clear();
    runtimes_.erase(id);
  }
  void stop(const std::string &id, bool discard_if_empty = false) {
    terminals_.close_session(id);
    auto s = store_.get(id);
    auto it = runtimes_.find(id);
    s["state"] = it == runtimes_.end() ? "closed" : "closing";
    s["running"] = false;
    s["autoApproval"] = false;
    if (s.value("external", false))
      s["approvalForwarding"] = false;
    store_.save(s);
    if (it != runtimes_.end()) {
      if (!discard_if_empty)
        it->second->fresh_empty_web = false;
      auto p = it->second->process;
      if (it->second->reader)
        it->second->reader->close();
      if (it->second->external_approvals)
        it->second->external_approvals->close();
      if (!s.value("external", false) && s.contains("turnId"))
        p->request("turn/interrupt", {{"threadId", s.at("threadId")}, {"turnId", s.at("turnId")}},
                   [](Json, Json) {});
      p->close();
    }
  }
  void check_update() {
    try {
      // Only this setting is hot-reloaded; project/policy changes still need restart.
      config_["autoUpdate"] =
          read_json(config_file_).value("autoUpdate", Json(UpdateSettings{}.enabled));
      if (updater_.poll(config_, config_.at("relayUrl"),
                        runtimes_.empty() && archive_loading_.empty() && !history_readers_ &&
                            !listing_threads_ && file_requests_ == 0 && python_projects_.empty())) {
        std::cerr << Json{{"event", "auto_update_restarting"}, {"time", now()}}.dump() << '\n';
        update_restart_ = true;
        close();
      }
    } catch (const std::exception &error) {
      std::cerr << Json{{"event", "auto_update_failed"}, {"error", error_data(error)}}.dump()
                << '\n';
    }
  }
  void check_client_requests() {
    if (stopped_)
      return;
    if (approval_check_pending_) {
      approval_check_again_ = true;
      return;
    }
    approval_check_pending_ = true;
    auto work = asio::make_work_guard(io_);
    const auto relay = relay_url(config_.at("relayUrl"));
    const auto token = config_.at("token").get<std::string>();
    const auto host = config_.at("hostId");
    asio::post(approval_pool_, [this, relay, token, host, work = std::move(work)]() mutable {
      Json result, failure;
      try {
        result =
            http_json(relay, "/api/v1/agent/requests", nullptr, token, "", std::chrono::seconds(5));
        if (result.at("hostId") != host || !result.at("pending").is_array())
          throw Error("PROTOCOL_MISMATCH", "Invalid Agent approval list");
      } catch (const std::exception &error) {
        failure = error_data(error);
      }
      asio::post(io_, [this, result = std::move(result), failure = std::move(failure),
                       work = std::move(work)] {
        approval_check_pending_ = false;
        if (approval_check_again_) {
          approval_check_again_ = false;
          asio::post(io_, [this] { check_client_requests(); });
        }
        if (stopped_)
          return;
        if (!failure.is_null()) {
          if (!approval_check_failed_)
            std::cerr << Json{{"event", "client_approval_check_failed"},
                              {"error", failure},
                              {"message",
                               "Refresh requests explicitly or reconnect; Agent continues running"}}
                             .dump()
                      << '\n';
          approval_check_failed_ = true;
          return;
        }
        approval_check_failed_ = false;
        // Quote the config path for a POSIX shell, including spaces, quotes and '$'.
        std::string config_arg = "'";
        for (char c : std::filesystem::absolute(config_file_).u8string())
          config_arg += c == '\'' ? "'\\''" : std::string(1, c);
        config_arg += "'";
        std::set<std::string> pending;
        for (const auto &request : result.at("pending")) {
          if (!request.is_object() || !request.value("id", Json()).is_string() ||
              !valid_id(request.at("id").get<std::string>()) ||
              request.value("requestedHostId", Json()) != config_.at("hostId") ||
              (request.value("role", Json()) != "cli" && request.value("role", Json()) != "web"))
            continue;
          const auto id = request.at("id").get<std::string>();
          pending.insert(id);
          if (notified_requests_.count(id))
            continue;
          // JSON escapes untrusted names/messages so they cannot inject terminal commands.
          Json notice = {{"event", "client_approval_required"}};
          for (const auto *key : {"id", "role", "name", "requestedHostId", "message", "manager",
                                  "email", "code", "expires"})
            notice[key] = request.value(key, Json());
          if (request.value("manager", false)) {
            std::cerr
                << "Client administrator identity pairing requires a verified browser login.\n"
                << notice.dump() << "\nOpen: " << config_.at("relayUrl").get<std::string>()
                << "/#manager=" << id << '\n'
                << std::flush;
            continue;
          }
          std::cerr
              << "Client login approval required. Verify the pairing code, role and message.\n"
              << notice.dump() << "\nApprove: coc-agent approve " << id << " --config "
              << config_arg << "\nReject:  coc-agent reject " << id << " --config " << config_arg
              << '\n'
              << std::flush;
        }
        notified_requests_ = std::move(pending);
      });
    });
  }
  void maintain() {
    maintenance_.expires_after(std::chrono::seconds(30));
    maintenance_.async_wait([this](auto ec) {
      if (ec || stopped_)
        return;
      check_update();
      if (stopped_)
        return;
      try {
        prune_result_routes();
        for (auto &[id, r] : runtimes_) {
          // A lost final RESULT/ACK or output frame must recover without new business.
          // The maintenance timer already exists; idle streams emit no traffic.
          for (const auto &[stream, route] : r->result_routes) {
            if (route.at("epoch") != r->epoch)
              continue;
            const auto state = store_.delivery_result_state(stream);
            if (state.at("sent") > state.at("acked")) {
              const auto results = store_.delivery_results(stream, state.at("acked"));
              if (!results.empty()) {
                auto context = route;
                context["seq"] = results.at(0).at("seq");
                delivery_reply(id, context, nullptr);
              }
            }
          }
          if (r->rpc_delivery && r->epoch > 0) {
            const auto state = store_.output_state("rpc-output:" + id);
            if (state.at("sent") > state.at("acked")) {
              r->rpc_sent = state.at("acked");
              flush_rpc_output(id, r);
            }
          }
          std::vector<std::string> expired;
          for (auto &[key, a] : r->approvals)
            if (!r->external_approvals && now() - a.time > 600000)
              expired.push_back(key);
          for (auto &key : expired)
            answer(id, key, false);
          const auto session = store_.get(id);
          if (r->detached && cw_session_expired(session, now() - r->detached))
            stop(id);
        }
        size_t approvals = 0, commands = 0;
        for (const auto &[id, runtime] : runtimes_) {
          approvals += runtime->approvals.size();
          commands += runtime->commands.size();
        }
        const auto budget = store_.history_budget();
        const auto &history_usage = budget.at("global");
        Json active_history = Json::array();
        for (const auto &usage : budget.at("sessions"))
          if (runtimes_.count(usage.at("session"))) {
            auto row = usage;
            row["remainingBytes"] =
                budget.at("sessionLimit").get<int64_t>() - usage.at("bytes").get<int64_t>();
            row["remainingRecords"] =
                budget.at("sessionRecordLimit").get<int64_t>() - usage.at("records").get<int64_t>();
            active_history.push_back(row);
          }
        std::cerr << Json{{"event", "agent_metrics"},
                          {"time", now()},
                          {"runtimes", runtimes_.size()},
                          {"archiveReaders", archive_loading_.size()},
                          {"historyReaders", history_readers_},
                          {"historyPrepared", history_prepared_},
                          {"historySourceBytesSaved", source_bytes_saved_},
                          {"historyPreparationSkipped", history_prepare_skipped_},
                          {"approvals", approvals},
                          {"queuedCommands", commands},
                          {"pythonTasks", python_projects_.size()},
                          {"fileRequests", file_requests_},
                          {"fileQueueBytes", file_bytes_},
                          {"bufferedEvents", buffered_events_.size()},
                          {"activeHistory", active_history},
                          {"historyBytes", history_usage.at("bytes")},
                          {"historyRecords", history_usage.at("records")},
                          {"projects", projects_.usage()},
                          {"codexProcesses", CodexProcess::usage()},
                          {"runtimeResources", runtime_usage()},
                          {"eventBatches", event_batches_},
                          {"batchedEvents", event_count_},
                          {"eventBatchMaxUs", event_batch_max_us_},
                          {"storageIngressBytes", inbound_.load()},
                          {"relayEgressBytes", outbound_.load()}}
                         .dump()
                  << '\n';
        event_batches_ = event_count_ = 0;
        event_batch_max_us_ = 0;
        store_.cleanup();
        projects_.cleanup();
        for (auto route = history_routes_.begin(); route != history_routes_.end();) {
          history_notify(route->second);
          if (route->second.value("expired", false))
            route = history_routes_.erase(route);
          else
            ++route;
        }
        history_schedule();
        store_.history_retire_next();
        recover_queue_promise();
        if (!file_cleanup_pending_) {
          file_cleanup_pending_ = true;
          auto work = asio::make_work_guard(io_);
          asio::post(file_pool_, [this, work = std::move(work)]() mutable {
            Json failure;
            try {
              files_.cleanup();
            } catch (const std::exception &error) {
              failure = error_data(error);
            }
            asio::post(io_, [this, failure = std::move(failure), work = std::move(work)] {
              file_cleanup_pending_ = false;
              if (!failure.is_null()) {
                std::cerr << Json{{"event", "file_maintenance_failure"}, {"error", failure}}.dump()
                          << '\n';
                close();
              }
            });
          });
        }
      } catch (const std::exception &error) {
        std::cerr << Json{{"event", "maintenance_failure"},
                          {"error", error_data(error)},
                          {"time", now()}}
                         .dump()
                  << '\n';
        close();
        return;
      }
      maintain();
    });
  }
  void close() {
    if (stopped_)
      return;
    try {
      flush_events();
    } catch (const std::exception &error) {
      std::cerr << Json{{"event", "shutdown_flush_failure"}, {"error", error_data(error)}}.dump()
                << '\n';
    }
    stopped_ = true;
    if (ide_)
      ide_->close();
    ide_.reset();
    terminals_.clear();
    project_control_.reset();
    event_timer_.cancel();
    remote_restart_timer_.cancel();
    asio::post(file_pool_, [this] { files_.clear(); });
    retry_.cancel();
    maintenance_.cancel();
    history_retry_.cancel();
    signals_.cancel();
    asio::post(relay_io_, [this] {
      if (socket_)
        socket_->close();
    });
    auto running = runtimes_;
    for (auto &[id, runtime] : running) {
      try {
        if (!runtime->fresh_empty_web)
          store_.remember_restart(store_.get(id), runtime->approvals.empty());
        stop(id);
      } catch (const std::exception &error) {
        std::cerr << Json{{"event", "shutdown_storage_failure"},
                          {"sessionId", id},
                          {"error", error_data(error)}}
                         .dump()
                  << '\n';
        runtime->process->close();
      }
    }
  }
};

bool wait_agent_retry() {
  asio::io_context io;
  asio::signal_set signals(io, SIGINT, SIGTERM);
#ifndef _WIN32
  signals.add(SIGUSR1);
#endif
  asio::steady_timer retry(io);
  bool exiting = false;
  signals.async_wait([&](auto ec, int signal) {
    if (!ec) {
      exiting = signal == SIGINT || signal == SIGTERM;
      retry.cancel();
    }
  });
  retry.expires_after(std::chrono::seconds(30));
  retry.async_wait([&](auto ec) {
    if (!ec)
      signals.cancel();
  });
  std::cerr << "Agent initialization or runtime failed; retrying in 30 seconds; "
               "Agent continues running\n";
  io.run();
  return exiting;
}

int run_agent(int argc, char **argv, const Options &options, const std::filesystem::path &file) {
  for (;;) {
    bool started = false;
    try {
      // Each attempt owns a fresh executor and runtime. Failed storage must be
      // reopened and validated before any new work can be admitted.
      auto config = read_json(file);
      configure_proxy(options.get("proxy", config.value("proxy", "")));
      configure_access(options.get("access-config", config.value("cloudflareAccessFile", "")));
      config = agent_config(std::move(config));
      config["proxy"] = options.get("proxy", config.value("proxy", ""));
      update_settings(config);
      verify_codex(config);
      asio::io_context io;
      AgentUpdater updater;
      bool restart = false, remote_restart = false, exiting = false;
      {
        Agent agent(io, config, file, updater);
        agent.start();
        started = true;
        io.run();
        restart = agent.update_restart();
        remote_restart = agent.remote_restart();
        exiting = agent.exit_requested();
      }
      if (exiting)
        return 0;
      if (remote_restart)
        restart_process(argc, argv);
      if (restart && updater.install())
        restart_updated(argc, argv);
    } catch (const std::exception &error) {
      std::cerr << error_data(error).dump() << '\n';
      if (!started)
        repair_startup(file, true, error);
    } catch (...) {
      std::cerr << "Unknown Agent runtime failure\n";
    }
    if (wait_agent_retry())
      return 0;
  }
}
} // namespace coc
int coc_main(int argc, char **argv) {
  try {
#ifdef _WIN32
    coc::windows_console();
#else
    signal(SIGPIPE, SIG_IGN);
#endif
    if (argc == 2 && std::string(argv[1]) == "--version") {
      std::cout << COC_BUILD_JSON << '\n';
      return 0;
    }
    coc::Options options(argc, argv);
    if (options.values.count("manager"))
      throw coc::Error("USAGE", "--manager is only supported by coc-client login");
    if (options.values.count("message"))
      throw coc::Error("USAGE", "--message is only supported by coc-client paired login");
    auto command = options.args.empty() ? "help" : options.args[0];
    auto file = std::filesystem::u8path(options.get(
        "config", coc::config_path("COC_AGENT_CONFIG", "coc-agent/agent.json").u8string()));
    if (command == "help") {
      std::cout
          << "Usage: coc-agent "
             "<login|logout|name|proxy|status|wake-url|access-emails|requests|approve|reject|"
             "doctor|project|admin-email|run|update|--"
             "version> "
             "[--config "
             "PATH] "
             "[--relay URL] "
             "[--proxy URL] [--access-config FILE] [--name NAME] [--project PATH] [--project-id "
             "ID] [--api-key]\n"
             "login --api-key: read COC_API_KEY or prompt securely; otherwise approve the "
             "displayed request in the management website. logout only "
             "removes local credentials.\n"
             "requests: list CC/CW requests explicitly targeting this Agent.\n"
             "approve REQUEST_ID / reject REQUEST_ID: after checking the pairing code and role, "
             "handle one targeted request with this Agent credential.\n";
      std::cout << "project list|browse PATH|add PATH [--mkdir] [--name NAME] [--project-id "
                   "ID]|rename ID NAME|remove ID\n";
      std::cout << "admin-email EMAIL: bind administrator email; empty string clears.\n";
      std::cout << "wake-url URL: save and register wake URL; use an empty URL to clear it.\n";
      std::cout
          << "access-emails [EMAIL...]: save and register CW email access; no emails clears it.\n";
      return 0;
    }
    if (options.api_key && command != "login")
      throw coc::Error("USAGE", "--api-key is only valid for login");
    if (command == "run")
      return coc::run_agent(argc, argv, options, file);
    const auto settings =
        std::filesystem::exists(file) ? coc::read_json(file) : coc::Json::object();
    coc::configure_proxy(command == "proxy" ? ""
                                            : options.get("proxy", settings.value("proxy", "")));
    const auto access_file = coc::configure_access(
        options.get("access-config", settings.value("cloudflareAccessFile", "")));
    if (command == "project") {
      auto config = coc::agent_config(settings);
      std::cout << coc::local_project_request(config, coc::project_arguments(options)).dump(2)
                << '\n';
      return 0;
    }
    if (command == "update") {
      auto config = std::filesystem::exists(file) ? coc::read_json(file) : coc::Json::object();
      auto update = coc::prepare_update(
          config, options.get("relay", config.value("relayUrl", "https://r.xlogic.cc")), true);
      if (update) {
        update->install();
        std::cout << update->release.dump(2) << '\n';
      } else
        std::cout << "Already up to date\n";
      return 0;
    }
    std::unique_ptr<coc::PrivateLock> config_lock;
    if (command == "login" || command == "logout" || command == "wake-url" || command == "name" ||
        command == "proxy" || command == "access-emails" || command == "admin-email")
      config_lock = std::make_unique<coc::PrivateLock>(file);
    if (command == "proxy" || command == "name") {
      if (options.args.size() != 2)
        throw coc::Error("USAGE", command + " VALUE");
      auto config = settings;
      if (command == "proxy") {
        coc::configure_proxy(options.args[1]);
        config["proxy"] = options.args[1];
      } else {
        auto name = coc::display_name(options.args[1]);
        if (!config.value("token", "").empty())
          coc::http_json(coc::relay_url(config.at("relayUrl")), "/api/v1/instance/name",
                         {{"displayName", name}}, config.at("token"));
        config["displayName"] = name;
      }
      coc::save_private(file, config);
      std::cout << "Configuration saved; restart a running Agent to reload.\n";
      return 0;
    }
    if (command == "login") {
      if (options.args.size() != 1)
        throw coc::Error("USAGE", "Unexpected login argument");
      coc::Json config;
      if (std::filesystem::exists(file)) {
        config = coc::read_json(file);
        if (!config.value("token", "").empty())
          throw coc::Error("ALREADY_LOGGED_IN",
                           "Local A credential exists; use status or logout first");
      }
      if (!config.contains("dataDir"))
        config["dataDir"] = (std::filesystem::absolute(file).parent_path() / "data").u8string();
      if (!config.contains("projects"))
        config["projects"] = coc::Json::array();
      if (!options.get("project").empty() && config["projects"].empty()) {
        auto path = std::filesystem::canonical(std::filesystem::u8path(options.get("project")));
        auto id = options.get("project-id", "my-project");
        if (!std::filesystem::is_directory(path) || !coc::valid_id(id))
          throw coc::Error("CONFIG_ERROR", "Invalid project");
        config["projects"].push_back({{"id", id}, {"name", id}, {"path", path.u8string()}});
      }
      const auto name = coc::display_name(
          options.get("name", config.value("displayName", coc::asio::ip::host_name())));
      config["displayName"] = name;
      config["proxy"] = options.get("proxy", settings.value("proxy", ""));
      if (!access_file.empty())
        config["cloudflareAccessFile"] = access_file;
      auto grant = coc::device_login(options.get("relay", "https://r.xlogic.cc"), "agent", name, "",
                                     options.api_key);
      config["relayUrl"] = grant.at("relay");
      config["hostId"] = grant.at("hostId");
      config["token"] = grant.at("token");
      config["wakeUrl"] = config.value("wakeUrl", "");
      config["accessEmails"] = config.value("accessEmails", coc::Json::array());
      config = coc::agent_config(std::move(config));
      const auto updates = coc::update_settings(config);
      config["autoUpdate"] = {{"enabled", updates.enabled}, {"platform", updates.platform}};
      coc::save_private(file, config);
      std::cout << "Agent authorized: " << grant.at("hostId") << "\nConfig: " << file << '\n';
      return 0;
    }
    if (command == "logout") {
      auto config = coc::read_json(file);
      config["token"] = "";
      coc::save_private(file, config);
      std::cout << "Local credential removed; stop any running Agent separately. Relay "
                   "authorization is unchanged.\n";
      return 0;
    }
    if (command == "admin-email") {
      if (options.args.size() != 2)
        throw coc::Error("USAGE", "admin-email EMAIL (empty string clears)");
      auto config = coc::read_json(file);
      auto email = options.args[1];
      if (!email.empty())
        email = coc::access_emails(coc::Json::array({email})).at(0);
      coc::http_json(coc::relay_url(config.at("relayUrl")), "/api/v1/agent/admin-email",
                     {{"email", email}}, config.at("token"));
      config["adminEmail"] = email;
      coc::save_private(file, config);
      std::cout << "Agent administrator email registered; platform override takes priority.\n";
      return 0;
    }
    if (command == "access-emails") {
      auto config = coc::read_json(file);
      auto emails = coc::Json::array();
      for (size_t i = 1; i < options.args.size(); ++i)
        emails.push_back(options.args[i]);
      emails = coc::access_emails(emails);
      coc::http_json(coc::relay_url(config.at("relayUrl")), "/api/v1/agent/access-emails",
                     {{"emails", emails}}, config.at("token"));
      config["accessEmails"] = emails;
      coc::save_private(file, config);
      std::cout << "CW email access registered; administrator override takes priority.\n";
      return 0;
    }
    if (command == "wake-url") {
      if (options.args.size() != 2)
        throw coc::Error("USAGE", "wake-url URL (empty URL clears configuration)");
      auto config = coc::read_json(file);
      const auto url = coc::wake_url(options.args[1]);
      coc::http_json(coc::relay_url(config.at("relayUrl")), "/api/v1/agent/wake-url",
                     {{"wakeUrl", url}}, config.at("token"));
      config["wakeUrl"] = url;
      coc::save_private(file, config);
      std::cout << "Wake URL saved; administrator override takes priority. Restart a running "
                   "Agent to reload its local configuration.\n";
      return 0;
    }
    if (command == "doctor") {
      auto result = coc::doctor(coc::read_json(file), true);
      std::cout << result.dump(2) << '\n';
      return result["ok"] == true ? 0 : 1;
    }
    if (command == "requests" || command == "approve" || command == "reject") {
      const bool decision = command != "requests";
      if (options.args.size() != (decision ? 2 : 1) ||
          (decision && !coc::valid_id(options.args[1])))
        throw coc::Error("USAGE", "Use requests, approve REQUEST_ID or reject REQUEST_ID");
      const auto config = coc::read_json(file);
      const auto token = config.value("token", "");
      if (token.empty())
        throw coc::Error("UNAUTHORIZED", "Agent login required");
      auto path = std::string("/api/v1/agent/requests");
      if (decision)
        path += "/" + options.args[1] + "/" + command;
      std::cout << coc::http_json(coc::relay_url(config.at("relayUrl")), path,
                                  decision ? coc::Json::object() : coc::Json(nullptr), token)
                       .dump(2)
                << '\n';
      return 0;
    }
    if (command == "status") {
      auto config = coc::read_json(file);
      std::cout << coc::credential_status({{"relay", config.at("relayUrl")},
                                           {"role", "agent"},
                                           {"token", config.at("token")}})
                       .dump(2)
                << '\n';
      return 0;
    }
    throw coc::Error("USAGE", "Unknown command: " + command);
  } catch (const std::exception &e) {
    std::cerr << coc::error_data(e).dump() << '\n';
    return 1;
  }
}

#ifdef _WIN32
int wmain(int argc, wchar_t **argv) {
  std::vector<std::string> values;
  for (int i = 0; i < argc; ++i)
    values.push_back(coc::utf8(argv[i]));
  std::vector<char *> arguments;
  for (auto &value : values)
    arguments.push_back(value.data());
  arguments.push_back(nullptr);
  return coc_main(argc, arguments.data());
}
#else
int main(int argc, char **argv) { return coc_main(argc, argv); }
#endif
