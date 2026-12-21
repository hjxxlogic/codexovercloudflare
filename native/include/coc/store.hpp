#pragma once
#include "common.hpp"
#include <functional>
#include <limits>
#include <map>
#include <sqlite3.h>
namespace coc {
class Store {
public:
  struct Lock {
#ifdef _WIN32
    void *handle = nullptr;
#else
    int fd = -1;
#endif
    explicit Lock(const std::string &dir, bool exclusive);
    ~Lock();
    Lock(const Lock &) = delete;
    Lock &operator=(const Lock &) = delete;
  };

private:
  Json history_policy_;
  int64_t history_pack_seq_ = std::numeric_limits<int64_t>::min();
  int64_t history_pack_start_ = -1;
  int64_t history_journal_seq_ = std::numeric_limits<int64_t>::min();
  int64_t history_inline_seq_ = std::numeric_limits<int64_t>::min();
  int64_t history_prepare_seq_ = std::numeric_limits<int64_t>::min();
  std::string queue_recovery_key_, queue_command_stream_, history_retire_session_;
  int64_t queue_command_seq_ = 0;
  Lock lock_;
  sqlite3 *db_ = nullptr;
  std::string delivery_instance_;
  std::string cache_namespace_;
  bool authoritative_ = false;
  bool cleaning_ = false;
  int64_t next_retention_cleanup_ = 0;
  std::map<std::string, int64_t> delivery_activity_;
  int64_t protected_history_seq_ = std::numeric_limits<int64_t>::min();
  Json register_source(const std::string &session, int64_t seq, const Json &origin,
                       const Json &entry, const Json &expected, bool replacing);
  void retention_init();
  void cache_forget(const std::string &physical_key);
  void cache_uncharge(const std::string &physical_key);
  void history_budget_init(bool authoritative);
  int64_t archive_sequence();
  int64_t history_head(const std::string &session);
  Json history_inline_text(const std::string &session, int64_t seq);
  Json history_reserved_event(const std::string &session, const std::string &owner,
                              const std::string &type, const Json &data);
  std::string operation_key(const Json &intent);
  void local_operation_save(const std::string &request, const Json &record);
  std::map<std::string, sqlite3_stmt *> statements_;
  void clear_statements();
  void delivery_check_control(const std::string &stream);
  void delivery_reserve(const std::string &stream, const std::string &session,
                        const std::string &lane, int64_t slots, int64_t bytes);
  void delivery_release(const std::string &stream);
  // Only unaccepted, replayable imports may reject quota inside a rollbackable transaction.
  bool history_import_ = false;
  std::function<void()> storage_failure_;
  [[noreturn]] void fail(int code);
  Json project(const std::string &id, Json event);
  Json query(const std::string &sql, const Json &args = Json::array());
  void run(const std::string &sql, const Json &args = Json::array());

public:
  explicit Store(const std::string &dir, bool authoritative = true,
                 const std::string &cache_namespace = "",
                 const Json &history_policy = Json::object());
  ~Store();
  Store(const Store &) = delete;
  Store &operator=(const Store &) = delete;
  void on_failure(std::function<void()> callback) { storage_failure_ = std::move(callback); }
  Json thread_state(const std::string &thread);
  Json thread_job(const std::string &key);
  bool thread_pending(const std::string &thread);
  void thread_plan(const std::string &key, const Json &plan);
  void thread_abandon(const std::string &key);
  Json thread_apply(const std::string &key, const Json &threads);
  void save(const Json &session);
  Json sessions(bool active_only = false);
  void remember_restart(const Json &session, bool allow_continue);
  Json take_restarts();
  Json thread_note(const std::string &project, const std::string &thread);
  Json update_note(const Json &request);
  Json session_page(const Json &filters);
  Json get(const std::string &id, bool include_deleted = false);
  Json event(const std::string &id, const std::string &type, const Json &data);
  Json observation_event(const std::string &id, const std::string &type, const Json &data);
  Json event_batch(const Json &entries);
  Json history_turn_admit(const std::string &session, const Json &input, const Json &user,
                          const Json &task, bool start);
  Json prompt_queue_command(const std::string &session, const Json &command, const Json &context);
  Json prompt_queue_state(const std::string &session, const std::string &id,
                          const std::string &state, const std::string &error = "");
  Json replay(const std::string &id, int64_t after);
  Json history(const std::string &id, int64_t before = 0, int64_t after = -1, int version = 2,
               int64_t generation = -1, const std::string &owner = "", bool tool_previews = false);
  Json history_retire(const std::string &session);
  Json retention_cleanup(int64_t time = -1);
  std::string operation_instance();
  void history_retire_next();
  Json history_subscription(const Json &request);
  Json history_hint(const Json &request);
  Json history_budget();
  Json history_compact();
  Json history_inline_compact();
  Json history_journal_compact(const std::string &target = "");
  Json history_cache_compact(const Json &verified = nullptr);
  Json history_source_register(const std::string &session, int64_t seq, const Json &origin,
                               const Json &entry, const Json &expected = nullptr);
  Json history_source(const std::string &session, int64_t seq, const Json &origin);
  Json history_source_candidate();
  Json runtime_source_candidate(const std::string &session, int64_t &cursor);
  int64_t replace_history_body(const Json &candidate, const Json &origin, const Json &entry);
  Json history_client_reference(const std::string &session, int64_t seq, const std::string &owner);
  Json history_source_plan(const std::string &session, int64_t seq, const Json &reference = nullptr,
                           const std::string &owner = "");
  Json history_recovered_content(const std::string &session, const Json &reference,
                                 const Json &origin, const Json &entry, int64_t offset,
                                 const std::string &owner = "", bool tool_record = false);
  std::string history_source_recover(const std::string &session, int64_t seq, const Json &origin,
                                     const Json &entry);

  void history_reserve(const std::string &session, int64_t bytes, int64_t records = 1,
                       const std::string &owner = "");
  void history_release(const std::string &session, const std::string &owner = "");
  Json history_queue_accept(const std::string &session, const std::string &owner, const Json &data);
  Json history_runtime_close(const std::string &session, const Json &data);
  void history_reserve_output(const std::string &session, int64_t bytes, int64_t records);
  void history_require_capacity(const std::string &session, int64_t bytes, int64_t records);
  Json operation_begin(const Json &intent, const std::string &action, const Json &data);
  void operation_session(const std::string &key, const Json &session);
  Json operation_finish(const std::string &key, Json envelope);
  Json operation_ack(const Json &intent, const std::string &action, const Json &data);
  Json operation_budget();
  Json operation_queue_candidate();
  Json command_queue_candidate();
  Json command_queue_reconcile(const Json &candidate, const Json &queued);
  Json operation_queue_reconcile(const Json &candidate, const Json &queued);
  Json upload_record(const std::string &root, const std::string &owner, const std::string &id);
  Json upload_prepare(const std::string &root, const std::string &owner, const std::string &id,
                      const Json &body);
  void upload_complete(const std::string &root, const std::string &owner, const std::string &id,
                       const Json &result, bool reclaimed);
  Json upload_budget();
  Json local_operation(const std::string &request);
  Json local_operation_prepare(const std::string &request, const std::string &path,
                               const Json &body, const std::string &instance);
  void local_operation_finish(const std::string &request, const Json &envelope,
                              const Json &receipt);
  void local_operation_confirm(const std::string &request);
  void local_operation_expire(const std::string &request);
  Json history_reference(const std::string &id, int64_t seq);
  Json history_content(const std::string &id, const Json &reference, int64_t offset,
                       const std::string &owner = "");
  Json content(const std::string &id, int64_t seq, int64_t offset, int64_t revision = -1,
               bool tool_record = false);
  void archive_page(const std::string &id, const Json &events, const Json &cursor);
  Json external_item(const std::string &id, const std::string &turn, Json item,
                     bool historical = false);
  Json archive_event(const std::string &id, const std::string &type, const Json &data);
  const std::string &delivery_instance() const { return delivery_instance_; }
  Json control_state(const std::string &session);
  Json endpoint_claim(const std::string &session, const std::string &owner,
                      const std::string &claim, bool takeover, const Json &resume,
                      bool connected = true);
  Json endpoint_attach(const std::string &session, const std::string &owner,
                       const std::string &ticket);
  void endpoint_stream(const std::string &session, const std::string &owner,
                       const std::string &stream);
  Json control_apply(const std::string &session, int64_t epoch, const std::string &control_id,
                     const std::string &owner);
  void delivery_bind(const std::string &stream, int64_t epoch, const std::string &control_id);
  Json delivery_target(const std::string &stream, int64_t seq);
  Json delivery_cancel(const std::string &session, const Json &target);
  Json delivery_open(const std::string &stream, const std::string &session, int64_t slots,
                     int64_t bytes, const std::string &lane = "normal");
  Json delivery_window(const std::string &stream);
  void delivery_verify(const std::string &stream, const Json &allocation);
  void delivery_close(const std::string &stream);
  void delivery_retire_session(const std::string &session);
  Json delivery_budget();
  void delivery_scope(const std::string &stream, const std::string &session);
  Json delivery_receive(const std::string &stream, int64_t seq, int64_t end,
                        const std::string &body);
  bool delivery_start(const std::string &stream, int64_t seq);
  void delivery_finish(const std::string &stream, int64_t seq, const Json &result);
  Json delivery_result_state(const std::string &stream);
  bool delivery_result_pending(const std::string &stream);
  void delivery_result_ack(const std::string &stream, int64_t received, int64_t bytes);
  Json delivery_content(const std::string &stream, int64_t result_seq, int64_t offset);
  Json delivery_results(const std::string &stream, int64_t after);
  Json delivery_record(const std::string &stream, int64_t seq);
  Json delivery_heads(const std::string &session);
  Json output_state(const std::string &stream);
  Json output_append(const std::string &stream, const Json &payload);
  void output_ack(const std::string &stream, int64_t received, int64_t byte_credit = -1);
  Json output_receive(const std::string &key, int64_t seq, int64_t end, const std::string &body,
                      const std::string &instance);
  void output_consumed(const std::string &key, int64_t seq);
  void output_publish(const std::string &stream, int64_t sent);
  Json output_page(const std::string &stream, int64_t after);
  void cleanup();
  void cache_put(const std::string &key, const Json &value);
  bool cache_replace(const std::string &key, const Json &previous, const Json &value);
  void local_reserve(const std::string &key, const std::string &kind);
  Json local_budget();
  Json cache_get(const std::string &key);
  void cache_clear();
};
} // namespace coc
