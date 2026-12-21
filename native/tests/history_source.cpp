#include "coc/delivery.hpp"
#include "coc/external.hpp"
#include "coc/history_projection.hpp"
#include <fstream>
#include <iostream>
#ifndef _WIN32
#include <sys/stat.h>
#endif
using namespace coc;
namespace {
template <class F> void rejects_source(F fn, const std::string &code) {
  try {
    fn();
  } catch (const Error &error) {
    if (error.code == code)
      return;
    throw std::runtime_error("Expected " + code + ", got " + error.code);
  }
  throw std::runtime_error("Expected " + code);
}
void origin_cases() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-origin-" + uuid());
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  const auto home = root / ".codex";
  const auto project = root / "project";
  std::filesystem::create_directories(home / "sessions");
  std::filesystem::create_directories(project);
  auto file = home / "sessions" / "thread.jsonl";
  std::ofstream(file) << "initial";
  Json thread = {
      {"id", "thread"}, {"createdAt", 1}, {"cwd", project.u8string()}, {"path", file.u8string()}};
  const auto origin = history_source_origin(thread, home, project.u8string());
  if (origin.at("environment").get<std::string>().size() != 64)
    throw std::runtime_error("Missing source identity digest");
  std::ofstream(file, std::ios::app) << "append";
  if (history_source_origin(thread, home, project.u8string()) != origin)
    throw std::runtime_error("Ordinary source append changed instance identity");
  std::filesystem::create_directories(home / "archived");
  const auto archived = home / "archived" / "thread.jsonl";
  std::filesystem::rename(file, archived);
  file = archived;
  thread["path"] = file.u8string();
  if (history_source_origin(thread, home, project.u8string()) != origin)
    throw std::runtime_error("Archiving the same source file should retain identity");
  const auto replacement = home / "replacement.jsonl";
  std::ofstream(replacement) << "initialappend";
  std::filesystem::rename(replacement, file);
  const auto replaced = history_source_origin(thread, home, project.u8string());
  if (replaced == origin)
    throw std::runtime_error("Same-path source replacement reused old instance identity");
  thread["createdAt"] = 2;
  if (history_source_origin(thread, home, project.u8string()) == replaced)
    throw std::runtime_error("Changed thread creation identity was ignored");
  thread["createdAt"] = 1;
  std::filesystem::remove(file);
  rejects_source([&] { history_source_origin(thread, home, project.u8string()); },
                 "CONTENT_UNAVAILABLE");
  std::ofstream(project / "outside.jsonl") << "outside";
  thread["path"] = (project / "outside.jsonl").u8string();
  rejects_source([&] { history_source_origin(thread, home, project.u8string()); }, "FORBIDDEN");
  thread["path"] = nullptr;
  rejects_source([&] { history_source_origin(thread, home, project.u8string()); },
                 "CONTENT_UNAVAILABLE");
  thread["path"] = (home / "sessions").u8string();
  rejects_source([&] { history_source_origin(thread, home, project.u8string()); },
                 "CONTENT_UNAVAILABLE");
#ifndef _WIN32
  const auto fifo = home / "fifo";
  if (mkfifo(fifo.c_str(), 0600) != 0)
    throw std::runtime_error("Create source FIFO fixture");
  thread["path"] = fifo.u8string();
  rejects_source([&] { history_source_origin(thread, home, project.u8string()); },
                 "CONTENT_UNAVAILABLE");
  std::filesystem::create_symlink(project / "outside.jsonl", home / "escape.jsonl");
  thread["path"] = (home / "escape.jsonl").u8string();
  rejects_source([&] { history_source_origin(thread, home, project.u8string()); }, "FORBIDDEN");
#endif
}
void durable_source_cases() {
  const auto path = std::filesystem::temp_directory_path() / ("coc-source-map-" + uuid());
  std::filesystem::create_directories(path);
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{path};
  const auto sql = [](const std::filesystem::path &dir, const std::string &statement) {
    sqlite3 *db = nullptr;
    if (sqlite3_open((dir / "agent.db").u8string().c_str(), &db) != SQLITE_OK)
      throw std::runtime_error("Open source fixture");
    const int code = sqlite3_exec(db, statement.c_str(), nullptr, nullptr, nullptr);
    sqlite3_close(db);
    if (code != SQLITE_OK)
      throw std::runtime_error("Source fixture SQL failed");
  };
  const Json origin = {{"environment", std::string(64, 'a')},
                       {"projectPath", std::filesystem::canonical(path).u8string()}};
  const std::string session = "host~source";
  const Json entry = {{"turnId", "turn"},
                      {"completedAtMs", 1},
                      {"item",
                       {{"id", "item"},
                        {"type", "commandExecution"},
                        {"aggregatedOutput", "before|原输出🙂|after"}}}};
  int64_t seq = 0;
  Json registered, budget;
  {
    Store store((path / "data").u8string());
    store.save(
        {{"id", session}, {"projectId", "project"}, {"threadId", "thread"}, {"state", "closed"}});
    const auto event = store.event(session, "item/commandExecution/outputDelta",
                                   {{"turnId", "turn"}, {"itemId", "item"}, {"delta", "原输出🙂"}});
    seq = event.at("seq");
    store.history_reserve(session, 65536, 16);
    budget = store.history_budget();
    rejects_source([&] { store.history_source_register(session, seq, origin, entry); },
                   "BACKPRESSURE");
    if (store.history_budget() != budget)
      throw std::runtime_error("Source mapping consumed task promise");
    store.history_release(session);
    const auto before = store.history_budget();
    sql(path / "data", "CREATE TRIGGER fail_source BEFORE UPDATE ON transport2_history_budget "
                       "WHEN NEW.scope='@global' AND NEW.bytes>OLD.bytes "
                       "BEGIN SELECT RAISE(ABORT,'injected source accounting failure'); END");
    rejects_source([&] { store.history_source_register(session, seq, origin, entry); },
                   "STORAGE_ERROR");
    if (store.history_budget() != before || store.content(session, seq, 0).at("text") != "原输出🙂")
      throw std::runtime_error("Failed registration changed body or budget");
    rejects_source([&] { store.history_source(session, seq, origin); }, "CONTENT_UNAVAILABLE");
    sql(path / "data",
        "DROP TRIGGER fail_source; "
        "CREATE TRIGGER fail_proof BEFORE UPDATE OF recovery ON history "
        "WHEN NEW.recovery IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected proof failure'); END");
    rejects_source([&] { store.history_source_register(session, seq, origin, entry); },
                   "STORAGE_ERROR");
    if (store.history_budget() != before)
      throw std::runtime_error("Failed proof write retained session source charge");
    sql(path / "data",
        "DROP TRIGGER fail_proof; "
        "CREATE TEMP TABLE rollback_check(n INTEGER CHECK(n=0)); "
        "INSERT INTO rollback_check SELECT COUNT(*) FROM sessions WHERE source IS NOT NULL");
    registered = store.history_source_register(session, seq, origin, entry);
    budget = store.history_budget();
    if (registered.at("offset") != 7 ||
        registered.at("event").dump().find("原输出") != std::string::npos ||
        budget.at("global").at("records").get<int64_t>() !=
            before.at("global").at("records").get<int64_t>() + 1 ||
        budget.at("global").at("bytes") <= before.at("global").at("bytes"))
      throw std::runtime_error(
          "Source mapping must retain only bounded charged metadata and byte offset");
    if (store.history_source_register(session, seq, origin, entry) != registered ||
        store.history_budget() != budget)
      throw std::runtime_error("Repeated source registration is not idempotent");
    auto changed = entry;
    changed["item"]["aggregatedOutput"] = "different";
    rejects_source([&] { store.history_source_register(session, seq, origin, changed); },
                   "CONTENT_UNAVAILABLE");
    changed = entry;
    changed["completedAtMs"] = nullptr;
    rejects_source([&] { store.history_source_register(session, seq, origin, changed); },
                   "CONTENT_UNAVAILABLE");
    changed = entry;
    changed["item"]["status"] = "inProgress";
    rejects_source([&] { store.history_source_register(session, seq, origin, changed); },
                   "CONTENT_UNAVAILABLE");
    changed = entry;
    changed["turnId"] = "another";
    rejects_source([&] { store.history_source_register(session, seq, origin, changed); },
                   "CONTENT_UNAVAILABLE");
    if (store.history_budget() != budget)
      throw std::runtime_error("Rejected registration changed accounting");
  }
  {
    Store store((path / "data").u8string());
    if (store.history_source(session, seq, origin) != registered ||
        store.history_budget() != budget ||
        store.history_source_recover(session, seq, origin, entry) != "原输出🙂")
      throw std::runtime_error("Restart lost verified source, body span or accounting");
    auto other = origin;
    other["environment"] = std::string(64, 'b');
    rejects_source([&] { store.history_source(session, seq, other); }, "DELIVERY_STATE_MISMATCH");
    rejects_source([&] { store.history_source_register(session, seq, other, entry); },
                   "DELIVERY_STATE_MISMATCH");
    auto state = store.get(session);
    const auto before_rebind = store.history_budget().at("global");
    state["threadId"] = "different";
    store.save(state);
    rejects_source([&] { store.history_source(session, seq, origin); }, "CONTENT_UNAVAILABLE");
    const auto after_rebind = store.history_budget().at("global");
    if (after_rebind.at("records").get<int64_t>() !=
            before_rebind.at("records").get<int64_t>() - 1 ||
        after_rebind.at("bytes") >= before_rebind.at("bytes"))
      throw std::runtime_error("Source invalidation did not refund its proof atomically");
    state["threadId"] = "thread";
    store.save(state);
    store.history_source_register(session, seq, origin, entry);
    const auto next = store.event(session, "item/commandExecution/outputDelta",
                                  {{"turnId", "turn"}, {"itemId", "item"}, {"delta", "追加"}});
    if (next.at("seq") != seq)
      throw std::runtime_error("Fixture changed stable history identity");
    rejects_source([&] { store.history_source(session, seq, origin); }, "CONTENT_UNAVAILABLE");
    sql(path / "data",
        "CREATE TEMP TABLE source_check(n INTEGER CHECK(n=0)); "
        "INSERT INTO source_check SELECT COUNT(*) FROM history WHERE recovery IS NOT NULL; "
        "INSERT INTO source_check SELECT COUNT(*) FROM transport2_history_entries "
        "WHERE key GLOB 'transport2_history_sources:*'");
  }
  {
    Store store((path / "external").u8string());
    store.save({{"id", session},
                {"projectId", "project"},
                {"threadId", "thread"},
                {"state", "closed"},
                {"external", true}});
    auto item = Json{{"id", "external"}, {"type", "agentMessage"}, {"text", "external body"}};
    const auto event = store.external_item(session, "turn", item);
    const Json external = {{"turnId", "turn"}, {"completedAtMs", 1}, {"item", item}};
    store.history_source_register(session, event.at("seq"), origin, external);
    if (store.history_source_recover(session, event.at("seq"), origin, external) != "external body")
      throw std::runtime_error("External source projection failed");
    item["text"] = "rewritten";
    store.external_item(session, "turn", item);
    rejects_source([&] { store.history_source(session, event.at("seq"), origin); },
                   "CONTENT_UNAVAILABLE");
    sql(path / "external",
        "CREATE TEMP TABLE source_check(n INTEGER CHECK(n=0)); "
        "INSERT INTO source_check SELECT COUNT(*) FROM history WHERE recovery IS NOT NULL; "
        "INSERT INTO source_check SELECT COUNT(*) FROM transport2_history_entries "
        "WHERE key GLOB 'transport2_history_sources:*'");
  }
  {
    Store store((path / "envelope").u8string());
    store.save(
        {{"id", session}, {"projectId", "project"}, {"threadId", "thread"}, {"state", "closed"}});
    const std::string diff = "unique-patch-body:" + std::string(20000, '+');
    Json item = {{"id", "patch"},
                 {"type", "fileChange"},
                 {"status", "completed"},
                 {"changes", Json::array({{{"path", "file"}, {"diff", diff}}})}};
    const auto event = store.event(session, "item/completed", {{"turnId", "turn"}, {"item", item}});
    item["startedAtMs"] = 1;
    item["completedAtMs"] = 2;
    const Json source_entry = {{"turnId", "turn"}, {"completedAtMs", 2}, {"item", item}};
    const auto source =
        store.history_source_register(session, event.at("seq"), origin, source_entry);
    if (source.at("event").dump().find("unique-patch-body") != std::string::npos ||
        !history_text_matches(
            store.history_source_recover(session, event.at("seq"), origin, source_entry),
            source.at("reference")))
      throw std::runtime_error("Large envelope source mapping duplicated or changed original body");
    const auto overlap =
        store.event(session, "item/commandExecution/outputDelta",
                    {{"turnId", "overlap"}, {"itemId", "overlap"}, {"delta", "ababaca"}});
    const Json overlap_entry = {
        {"turnId", "overlap"},
        {"completedAtMs", 1},
        {"item",
         {{"id", "overlap"}, {"type", "commandExecution"}, {"aggregatedOutput", "ababababacazz"}}}};
    const auto before_second = store.history_budget().at("global");
    if (store.history_source_register(session, overlap.at("seq"), origin, overlap_entry)
                .at("offset") != 4 ||
        store.history_source_recover(session, overlap.at("seq"), origin, overlap_entry) !=
            "ababaca")
      throw std::runtime_error("Repeated-prefix source span search is incorrect");
    const auto after_second = store.history_budget().at("global");
    if (after_second.at("records") != before_second.at("records") ||
        after_second.at("bytes").get<int64_t>() - before_second.at("bytes").get<int64_t>() > 256)
      throw std::runtime_error("Recovery proof duplicated session origin or allocated mapping row");
    sql(path / "envelope",
        "CREATE TEMP TABLE layout_check(n INTEGER CHECK(n=0)); "
        "INSERT INTO layout_check SELECT COUNT(*) FROM sqlite_master "
        "WHERE name='transport2_history_sources'; "
        "INSERT INTO layout_check SELECT COUNT(*) FROM history WHERE recovery IS NOT NULL AND "
        "(json_extract(recovery,'$.turnId') IS NOT NULL OR json_extract(recovery,'$.itemId') IS "
        "NOT NULL "
        "OR json_extract(recovery,'$.event') IS NOT NULL OR length(recovery)>256)");

    store.save({{"id", "host~other"}, {"projectId", "project"}, {"threadId", "thread"}});
    rejects_source([&] { store.history_source("host~other", event.at("seq"), origin); },
                   "CONTENT_UNAVAILABLE");
    sql(path / "envelope",
        "DELETE FROM history; CREATE TEMP TABLE source_check(n INTEGER CHECK(n=0)); "
        "INSERT INTO source_check SELECT COUNT(*) FROM history WHERE recovery IS NOT NULL; "
        "INSERT INTO source_check SELECT COUNT(*) FROM transport2_history_entries "
        "WHERE key GLOB 'transport2_history_sources:*'");
  }
  Json usage;
  {
    Store store((path / "limited").u8string());
    store.save(
        {{"id", session}, {"projectId", "project"}, {"threadId", "thread"}, {"state", "closed"}});
    const auto event = store.event(session, "item/commandExecution/outputDelta",
                                   {{"turnId", "turn"}, {"itemId", "item"}, {"delta", "原输出🙂"}});
    seq = event.at("seq");
    usage = store.history_budget().at("global");
  }
  {
    Store store((path / "limited").u8string(), true, "",
                {{"maxBytes", usage.at("bytes")},
                 {"maxSessionBytes", usage.at("bytes")},
                 {"minFreeDiskBytes", 1}});
    bool failed = false;
    store.on_failure([&] { failed = true; });
    rejects_source([&] { store.history_source_register(session, seq, origin, entry); },
                   "BACKPRESSURE");
    if (failed || store.history_budget().at("global") != usage)
      throw std::runtime_error(
          "Optional mapping capacity refusal caused storage failure or growth");
  }
}
Json seed_reader(const std::filesystem::path &root, bool prepared = true, bool inline_body = false,
                 bool file_body = false, bool started = false) {
  const auto home = root / ".codex";
  std::filesystem::create_directories(home);
  const auto path = home / "session.jsonl";
  std::ofstream(path) << "fixture";
  const Json metadata = {
      {"id", "normal"}, {"createdAt", 1}, {"cwd", root.u8string()}, {"path", path.u8string()}};
  const auto origin = history_source_origin(metadata, home, root.u8string());
  Store store((root / "state").u8string(), true, "",
              {{"cacheMaxBytes", prepared ? 10 : 0}, {"cacheTargetPercent", 100}});
  const std::string session = "host~source";
  store.save({{"id", session},
              {"projectId", "project"},
              {"threadId", "normal"},
              {"state", "closed"},
              {"mode", "web"},
              {"running", false}});
  const std::string item =
      prepared ? "ok" : (file_body ? "file" : (inline_body ? "inline" : "large"));
  std::string body = "你好🙂";
  if (!prepared) {
    body.clear();
    for (int i = 0; i < ((inline_body || file_body) ? 1400 : 2000); ++i)
      body += (inline_body || file_body) ? "a你🙂" : "你好🙂";
  }
  const Json patch = {
      {"id", item},
      {"type", "fileChange"},
      {"status", started ? "inProgress" : "completed"},
      {"changes",
       Json::array({{{"path", "original.txt"}, {"kind", {{"type", "update"}}}, {"diff", body}}})}};
  const auto event = file_body
                         ? store.event(session, started ? "item/started" : "item/completed",
                                       {{"turnId", "turn"}, {"item", patch}})
                         : store.event(session, "item/agentMessage/delta",
                                       {{"turnId", "turn"}, {"itemId", item}, {"delta", body}});
  const Json entry = {{"turnId", "turn"},
                      {"completedAtMs", 1},
                      {"item", {{"id", item}, {"type", "agentMessage"}, {"text", body}}}};
  const auto candidate = store.history_source_candidate();
  if (candidate.is_null() || candidate.at("seq") != event.at("seq") ||
      candidate.at("threadId") != "normal" || candidate.at("itemId") != item)
    throw std::runtime_error("Missing native-identity recovery candidate");
  if (!prepared)
    return store.history_reference(session, event.at("seq"));
  auto obsolete = candidate;
  obsolete["revision"] = -1;
  rejects_source(
      [&] { store.history_source_register(session, event.at("seq"), origin, entry, obsolete); },
      "CONTENT_UNAVAILABLE");
  const auto proof =
      store.history_source_register(session, event.at("seq"), origin, entry, candidate);
  const auto reference = proof.at("reference");
  sqlite3 *db = nullptr;
  if (sqlite3_open((root / "state" / "agent.db").u8string().c_str(), &db) != SQLITE_OK)
    throw std::runtime_error("Open recovery fixture");
  // Exercise transactional reclamation of redundant chunks.
  if (sqlite3_exec(
          db, "INSERT INTO chunks SELECT seq,0,json_extract(value,'$.data.delta') FROM history",
          nullptr, nullptr, nullptr) != SQLITE_OK)
    throw std::runtime_error("Seed legacy duplicate chunk");
  const Json verified = {
      {"session", session}, {"seq", event.at("seq")}, {"origin", origin}, {"entry", entry}};
  const auto before = store.history_budget();
  if (sqlite3_exec(db,
                   "CREATE TRIGGER fail_cache BEFORE DELETE ON chunks "
                   "BEGIN SELECT RAISE(ABORT,'injected cache failure'); END",
                   nullptr, nullptr, nullptr) != SQLITE_OK)
    throw std::runtime_error("Inject cache deletion failure");
  rejects_source([&] { store.history_cache_compact(verified); }, "STORAGE_ERROR");
  if (store.history_budget() != before ||
      store.content(session, event.at("seq"), 0).at("text") != "你好🙂")
    throw std::runtime_error("Failed cache eviction changed authoritative body or accounting");
  if (sqlite3_exec(db, "DROP TRIGGER fail_cache", nullptr, nullptr, nullptr) != SQLITE_OK)
    throw std::runtime_error("Remove cache fault");
  sqlite3_close(db);
  store.history_reserve(session, 65536, 16);
  if (store.history_cache_compact(verified).at("reclaimedRecords") != 0)
    throw std::runtime_error("Cache eviction ignored active reservation");
  store.history_release(session);
  const auto reclaimed = store.history_cache_compact(verified);
  if (reclaimed.at("reclaimedRecords") == 0 || reclaimed.at("cacheBytes") != 10 ||
      store.history_budget().at("global").at("bytes").get<int64_t>() !=
          before.at("global").at("bytes").get<int64_t>() -
              reclaimed.at("reclaimedBytes").get<int64_t>() ||
      store.history_reference(session, event.at("seq")) != reference)
    throw std::runtime_error("Cache eviction did not refund bytes or preserve immutable reference");
  std::filesystem::remove(path);
  if (store.history_content(session, reference, 1).at("text") != "好🙂")
    throw std::runtime_error("Intact inline body became dependent on missing Codex source");
  const auto page = store.history_recovered_content(session, reference, origin, entry, 1);
  if (page.at("text") != "好🙂" || page.at("nextOffset") != 3 || page.at("more") != false)
    throw std::runtime_error("Recovered page changed Unicode character offsets");
  rejects_source([&] { store.history_recovered_content(session, reference, origin, entry, -1); },
                 "INVALID_REQUEST");
  rejects_source([&] { store.history_recovered_content(session, reference, origin, entry, 4); },
                 "INVALID_REQUEST");
  auto altered = reference;
  altered["digest"] = std::string(64, 'a');
  altered["contentId"] = altered.at("digest");
  rejects_source([&] { store.history_recovered_content(session, altered, origin, entry, 0); },
                 "CONTENT_UNAVAILABLE");
  rejects_source([&] { store.history_content(session, altered, 0); }, "CONTENT_UNAVAILABLE");
  if (store.history_source_plan(session, event.at("seq")) != proof)
    throw std::runtime_error("Recovery plan changed after cache loss");
  const auto late = store.event(session, "item/agentMessage/delta",
                                {{"turnId", "turn"}, {"itemId", "ok"}, {"delta", "late"}});
  if (late.at("seq") != event.at("seq") ||
      store.content(session, late.at("seq"), 0).at("text") != "你好🙂late")
    throw std::runtime_error("Late delta failed to append to the intact inline prefix");
  rejects_source([&] { store.history_content(session, reference, 0); }, "CONTENT_UNAVAILABLE");
  return reference;
}
void runtime_recovery_cases() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-runtime-source-" + uuid());
  std::filesystem::create_directories(root);
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  const auto path = (root / "state").u8string();
  const std::string id = "host~live";
  const Json origin = {{"environment", std::string(64, 'a')},
                       {"projectPath", std::filesystem::canonical(root).u8string()}};
  Json saved = Json::array();
  {
    Store store(path);
    store.save({{"id", id},
                {"threadId", "thread"},
                {"projectId", "project"},
                {"mode", "web"},
                {"state", "ready"},
                {"running", true}});
    store.history_reserve(id, 16384, 8, "runtime-terminal");
    int64_t cursor = 0;
    for (const int size : {8000, 20000}) {
      const auto item = std::to_string(size);
      std::string text = std::string(size, 'x') + "你好🙂";
      const auto append = [&](const std::string &delta) {
        return store.event(id, "item/agentMessage/delta",
                           {{"turnId", "turn"}, {"itemId", item}, {"delta", delta}});
      };
      const int64_t seq = append(text).at("seq");
      auto candidate = store.runtime_source_candidate(id, cursor);
      if (candidate.is_null() || candidate.at("seq") != seq)
        throw std::runtime_error("Live scan did not select source body");
      Json entry = {{"turnId", "turn"},
                    {"completedAtMs", 1},
                    {"item", {{"id", item}, {"type", "agentMessage"}, {"text", text}}}};
      const auto replace = [&](Json value) {
        return store.replace_history_body(candidate, origin, value);
      };
      auto pending = entry;
      pending.erase("completedAtMs");
      rejects_source([&] { replace(pending); }, "CONTENT_UNAVAILABLE");
      append("tail");
      rejects_source([&] { replace(entry); }, "CONTENT_UNAVAILABLE");
      text += "tail";
      entry["item"]["text"] = text;
      cursor = seq - 1;
      candidate = store.runtime_source_candidate(id, cursor);
      store.history_reserve(id, 65536, 16);
      const auto ref = store.history_reference(id, seq);
      const auto before = store.history_budget();
      auto wrong = entry;
      wrong["item"]["text"] = "changed";
      rejects_source([&] { replace(wrong); }, "CONTENT_UNAVAILABLE");
      if (store.history_budget() != before || store.history_reference(id, seq) != ref)
        throw std::runtime_error("Rejected recovery changed reserved capacity or content");
      const auto savings = replace(entry);
      if (savings <= 0 || store.history_reference(id, seq) != ref ||
          !store.get(id).at("running").get<bool>())
        throw std::runtime_error("Live replacement changed reference or stopped producer");
      const auto after = store.history_budget();
      store.history_reserve(id, 65536, 16);
      if (store.history_budget() != after)
        throw std::runtime_error("Source preparation spent active output credit");
      rejects_source([&] { store.content(id, seq, 0); }, "CONTENT_UNAVAILABLE");
      const auto credential = store.history_client_reference(id, seq, "reader");
      rejects_source(
          [&] { store.history_recovered_content(id, credential, origin, entry, 0, "other"); },
          "FORBIDDEN");
      std::string read;
      for (int64_t offset = 0;;) {
        auto page =
            store.history_recovered_content(id, credential, origin, entry, offset, "reader");
        read += page.at("text").get<std::string>();
        if (!page.at("more").get<bool>())
          break;
        offset = page.at("nextOffset");
      }
      if (read != text || append("late").at("seq") == seq)
        throw std::runtime_error("Live recovery or next stream segment failed");
      saved.push_back({{"seq", seq}, {"entry", entry}, {"reference", ref}});
    }
    store.history_journal_compact();
    store.history_runtime_close(id, {{"state", "closed"}});
    const std::string idle = "host~short";
    store.save({{"id", idle},
                {"threadId", "thread"},
                {"projectId", "project"},
                {"mode", "cli"},
                {"state", "closed"},
                {"running", false}});
    const Json command = {
        {"type", "commandExecution"}, {"id", "cmd"},
        {"command", "echo fixture"},  {"exitCode", 0},
        {"status", "completed"},      {"aggregatedOutput", std::string(9000, 'c')}};
    const Json completed = {{"turnId", "turn"}, {"completedAtMs", 1}, {"item", command}};
    auto data = completed;
    data["contentTokenCount"] = 1234;
    const int64_t seq = store.event(idle, "item/completed", data).at("seq");
    const auto ref = store.history_reference(idle, seq);
    const auto next = store.history_source_candidate();
    if (!next.value("replaceBody", false) || next.at("seq") != seq)
      throw std::runtime_error("Short task did not offer verified replacement");
    store.history_reserve(idle, 16384, 8);
    rejects_source([&] { store.replace_history_body(next, origin, completed); }, "BACKPRESSURE");
    store.history_release(idle);
    if (store.replace_history_body(next, origin, completed) <= 0 ||
        store.history_recovered_content(idle, ref, origin, completed, 0).at("text") !=
            std::string(4096, 'c') ||
        store.history_recovered_content(idle, ref, origin, completed, 8192).at("text") !=
            std::string(808, 'c'))
      throw std::runtime_error("Idle command source did not reconstruct original output");
  }
  Store reopened(path);
  for (const auto &row : saved)
    if (reopened.history_reference(id, row.at("seq")) != row.at("reference") ||
        reopened.history_source_recover(id, row.at("seq"), origin, row.at("entry")) !=
            row.at("entry").at("item").at("text"))
      throw std::runtime_error("Restart lost verified source binding");
}
void candidate_scan_cases() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-candidate-" + uuid());
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  Store store(root.u8string());
  const std::string session = "host~candidate";
  store.save({{"id", session}, {"threadId", "thread"}, {"projectId", "project"}});
  for (int i = 0; i < 128; ++i)
    store.event(session, "warning", {{"message", "not a source item"}});
  const auto event =
      store.event(session, "item/agentMessage/delta",
                  {{"turnId", "turn"}, {"itemId", "item"}, {"delta", std::string(1000, 'x')}});
  if (!store.history_source_candidate().is_null())
    throw std::runtime_error("Candidate scan exceeded its bounded row slice");
  const auto candidate = store.history_source_candidate();
  if (candidate.is_null() || candidate.at("seq") != event.at("seq"))
    throw std::runtime_error("Candidate scan lost its position across slices");
  store.history_reserve(session, 65536, 16);
  for (int i = 0; i < 4; ++i)
    if (!store.history_source_candidate().is_null())
      throw std::runtime_error("Candidate scan selected an active durable reservation");
  store.history_release(session);
  auto state = store.get(session);
  state["running"] = true;
  store.save(state);
  for (int i = 0; i < 4; ++i)
    if (!store.history_source_candidate().is_null())
      throw std::runtime_error("Candidate scan selected a running session");
  state["running"] = false;
  store.save(state);
  bool found = false;
  for (int i = 0; i < 4; ++i)
    found = !store.history_source_candidate().is_null() || found;
  if (!found)
    throw std::runtime_error("Idle history did not become eligible after cursor wrap");
  const auto other_start = store.event(
      session, "item/started",
      {{"turnId", "turn"}, {"item", {{"id", "command"}, {"type", "commandExecution"}}}});
  const auto file_start = store.event(
      session, "item/started",
      {{"turnId", "turn"},
       {"item",
        {{"id", "file"},
         {"type", "fileChange"},
         {"changes", Json::array({{{"path", "file.txt"}, {"diff", std::string(1000, 'x')}}})}}}});
  const auto metadata = store.event(session, "item/completed",
                                    {{"turnId", "turn"},
                                     {"item",
                                      {{"id", "reasoning"},
                                       {"type", "reasoning"},
                                       {"summary", Json::array({std::string(1000, 'x')})}}}});
  const auto tiny = store.event(session, "item/agentMessage/delta",
                                {{"turnId", "turn"}, {"itemId", "tiny"}, {"delta", "x"}});
  bool found_file = false;
  for (int i = 0; i < 8; ++i) {
    const auto selected = store.history_source_candidate();
    if (selected.is_null())
      continue;
    if (selected.at("seq") == other_start.at("seq"))
      throw std::runtime_error("Unclassified start event selected for recovery preparation");
    if (selected.at("seq") == metadata.at("seq") || selected.at("seq") == tiny.at("seq"))
      throw std::runtime_error("No-savings inline metadata selected for source preparation");
    found_file = selected.at("seq") == file_start.at("seq") || found_file;
  }
  if (!found_file)
    throw std::runtime_error("File-change start was skipped by automatic preparation");
}
void cache_fifo_cases() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-cache-fifo-" + uuid());
  std::filesystem::create_directories(root);
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  Store store((root / "state").u8string(), true, "",
              {{"cacheMaxBytes", 20000}, {"cacheMaxSessionBytes", 20000}});
  const std::string session = "host~fifo";
  store.save(
      {{"id", session}, {"threadId", "thread"}, {"projectId", "project"}, {"external", true}});
  const Json origin = {{"environment", std::string(64, 'a')},
                       {"projectPath", std::filesystem::canonical(root).u8string()}};
  const auto fixed =
      store.event(session, "item/agentMessage/delta",
                  {{"turnId", "turn"}, {"itemId", "fixed"}, {"delta", "necessary body"}});
  const std::string cache_body(13000, 'c');
  Json references = Json::array(), witnesses = Json::array();
  for (int i = 0; i < 3; ++i) {
    const auto item = "item" + std::to_string(i);
    const auto event = store.external_item(
        session, "turn", {{"id", item}, {"type", "agentMessage"}, {"text", cache_body}});
    const Json entry = {{"turnId", "turn"},
                        {"completedAtMs", 1},
                        {"item", {{"id", item}, {"type", "agentMessage"}, {"text", cache_body}}}};
    witnesses.push_back(
        {{"session", session}, {"seq", event.at("seq")}, {"origin", origin}, {"entry", entry}});
    references.push_back(
        store.history_source_register(session, event.at("seq"), origin, entry).at("reference"));
  }
  if (store.history_cache_compact().at("reclaimedRecords") != 0)
    throw std::runtime_error("Persisted proof bypassed fresh source verification");
  const auto first = store.history_cache_compact(witnesses.at(0));
  const auto result = store.history_cache_compact(witnesses.at(1));
  if (first.at("reclaimedRecords") != 1 || result.at("reclaimedRecords") != 1 ||
      result.at("cacheBytes") > 16000)
    throw std::runtime_error("Cache did not trim oldest verified chunks to target");
  for (int i = 0; i < 2; ++i)
    rejects_source([&] { store.history_content(session, references.at(i), 0); },
                   "CONTENT_UNAVAILABLE");
  if (store.history_content(session, references.at(2), 0).at("text") !=
          cache_body.substr(0, 4096) ||
      store.content(session, fixed.at("seq"), 0).at("text") != "necessary body")
    throw std::runtime_error("FIFO evicted newest cache or unverified body");
  for (const auto &reference : references)
    if (store.history_reference(session, reference.at("seq")) != reference)
      throw std::runtime_error("FIFO changed immutable history reference");
}
void evicted_prefix_cases() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-evicted-prefix-" + uuid());
  std::filesystem::create_directories(root);
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  Store store((root / "state").u8string(), true, "", {{"cacheMaxBytes", 0}});
  const std::string session = "host~prefix", text(20000, 'x');
  store.save({{"id", session}, {"threadId", "thread"}, {"projectId", "project"}});
  const Json origin = {{"environment", std::string(64, 'a')},
                       {"projectPath", std::filesystem::canonical(root).u8string()}};
  const auto event = store.event(session, "item/agentMessage/delta",
                                 {{"turnId", "turn"}, {"itemId", "item"}, {"delta", text}});
  const Json entry = {{"turnId", "turn"},
                      {"completedAtMs", 1},
                      {"item", {{"id", "item"}, {"type", "agentMessage"}, {"text", text}}}};
  const auto proof = store.history_source_register(session, event.at("seq"), origin, entry);
  store.history_cache_compact(
      {{"session", session}, {"seq", event.at("seq")}, {"origin", origin}, {"entry", entry}});
  const auto next = store.event(session, "item/agentMessage/delta",
                                {{"turnId", "turn"}, {"itemId", "item"}, {"delta", "late"}});
  if (next.at("seq") == event.at("seq") ||
      store.content(session, next.at("seq"), 0).at("text") != "late" ||
      store.history_reference(session, event.at("seq")) != proof.at("reference") ||
      store.history_source_recover(session, event.at("seq"), origin, entry) != text)
    throw std::runtime_error("Late delta appended to an evicted prefix or destroyed its proof");
}
void over_limit_inline_cache_case() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-inline-limit-" + uuid());
  std::filesystem::create_directories(root);
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  const std::string session = "host~inline", text(6000, 'x');
  const Json origin = {{"environment", std::string(64, 'a')},
                       {"projectPath", std::filesystem::canonical(root).u8string()}};
  const Json entry = {{"turnId", "turn"},
                      {"completedAtMs", 1},
                      {"item", {{"id", "item"}, {"type", "agentMessage"}, {"text", text}}}};
  Json witness, reference;
  int64_t limit;
  {
    Store store((root / "state").u8string(), true, "", {{"cacheMaxBytes", 0}});
    store.save(
        {{"id", session}, {"threadId", "thread"}, {"projectId", "project"}, {"state", "closed"}});
    const auto event = store.event(session, "item/agentMessage/delta",
                                   {{"turnId", "turn"}, {"itemId", "item"}, {"delta", text}});
    reference =
        store.history_source_register(session, event.at("seq"), origin, entry).at("reference");
    witness = {
        {"session", session}, {"seq", event.at("seq")}, {"origin", origin}, {"entry", entry}};
    limit = store.history_budget().at("global").at("bytes").get<int64_t>() - 1;
  }
  Store lowered((root / "state").u8string(), true, "",
                {{"maxBytes", limit}, {"maxSessionBytes", limit}, {"cacheMaxBytes", 0}});
  bool failed = false;
  lowered.on_failure([&] { failed = true; });
  const auto before = lowered.history_budget();
  if (lowered.history_cache_compact(witness).at("reclaimedBytes") != 0 || failed ||
      lowered.history_budget() != before ||
      lowered.history_reference(session, reference.at("seq")) != reference)
    throw std::runtime_error("Over-limit inline preparation invoked fatal quota handling");
  if (lowered.history_journal_compact().at("removedEvents") == 0 ||
      lowered.history_cache_compact(witness).at("reclaimedBytes") <= 0 || failed)
    throw std::runtime_error("Journal cleanup did not unblock verified inline eviction");
}
void bounded_recovery_metadata_case() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-metadata-bound-" + uuid());
  std::filesystem::create_directories(root);
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  const auto dir = (root / "state").u8string();
  const std::string session = "host~metadata";
  // Exercise hard quota refusal, without the normal 80% cleanup watermark
  // retiring accepted recovery metadata before this fixture reaches its limit.
  const Json policy = {{"maxRecords", 64},
                       {"maxSessionRecords", 64},
                       {"cacheMaxBytes", 0},
                       {"cleanupThresholdPercent", 100}};
  const Json origin = {{"environment", std::string(64, 'a')},
                       {"projectPath", std::filesystem::canonical(root).u8string()}};
  Json witnesses = Json::array(), budget, history;
  bool rejected = false, failed_storage = false;
  {
    Store store(dir, true, "", policy);
    store.on_failure([&] { failed_storage = true; });
    store.save({{"id", session},
                {"threadId", "thread"},
                {"projectId", "project"},
                {"external", true},
                {"state", "closed"}});
    for (int i = 0; i < 100; ++i) {
      const Json item = {
          {"id", "item-" + std::to_string(i)},
          {"type", "fileChange"},
          {"status", "completed"},
          {"changes", Json::array({{{"path", "file.txt"}, {"diff", std::string(4000, 'x')}}})}};
      budget = store.history_budget();
      history = store.history(session);
      Json event;
      try {
        event = store.external_item(session, "turn", item);
      } catch (const Error &error) {
        if (error.code != "BACKPRESSURE")
          throw;
        rejected = true;
        if (store.history_budget() != budget || store.history(session) != history)
          throw std::runtime_error("Metadata exhaustion changed accepted history or accounting");
        rejects_source([&] { store.external_item(session, "turn", item); }, "BACKPRESSURE");
        break;
      }
      const Json entry = {{"turnId", "turn"}, {"completedAtMs", 1}, {"item", item}};
      // Bypass the one-second maintenance throttle so slow sanitizer runners
      // and fast Release builds exercise the same cleanup/admission ordering.
      if (store.retention_cleanup(now()).at("removed") != 0)
        throw std::runtime_error("Hard-quota fixture unexpectedly retired accepted history");
      const auto reference =
          store.history_source_register(session, event.at("seq"), origin, entry).at("reference");
      const auto reclaimed = store.history_cache_compact(
          {{"session", session}, {"seq", event.at("seq")}, {"origin", origin}, {"entry", entry}});
      if (reclaimed.at("reclaimedBytes") <= 0)
        throw std::runtime_error("Metadata-bound fixture failed to evict its verified body");
      store.history_journal_compact();
      witnesses.push_back({{"entry", entry}, {"reference", reference}});
      if (store.history_budget().at("global").at("records") > 64)
        throw std::runtime_error("Recovery metadata escaped the configured record budget");
    }
    if (!rejected || witnesses.size() < 3 || failed_storage)
      throw std::runtime_error(
          "Metadata limit must backpressure replayable imports, not stop storage");
    budget = store.history_budget();
    history = store.history(session);
  }
  Store reopened(dir, true, "", policy);
  if (reopened.history_budget() != budget || reopened.history(session) != history)
    throw std::runtime_error("Metadata exhaustion did not survive restart consistently");
  for (const auto &witness : witnesses) {
    const auto &reference = witness.at("reference");
    if (reopened.history_reference(session, reference.at("seq")) != reference ||
        !history_text_matches(reopened.history_source_recover(session, reference.at("seq"), origin,
                                                              witness.at("entry")),
                              reference))
      throw std::runtime_error("Metadata exhaustion lost an accepted immutable reference");
  }
}
void inline_cache_cases() {
  for (const auto *kind : {"stream", "external", "command", "file", "file-started", "mcp",
                           "external-file", "external-mcp"}) {
    const auto root = std::filesystem::temp_directory_path() / ("coc-inline-cache-" + uuid());
    std::filesystem::create_directories(root);
    struct Cleanup {
      std::filesystem::path path;
      ~Cleanup() { std::filesystem::remove_all(path); }
    } cleanup{root};
    const auto dir = root / "state";
    const std::string session = "host~inline", text(6000, 'x');
    const Json origin = {{"environment", std::string(64, 'a')},
                         {"projectPath", std::filesystem::canonical(root).u8string()}};
    Json reference, entry, budget;
    std::string original_body;
    {
      Store store(dir.u8string(), true, "", {{"cacheMaxBytes", 0}});
      const std::string shape = kind;
      const bool external = shape.rfind("external", 0) == 0, command = shape == "command",
                 file = shape == "file" || shape == "file-started" || shape == "external-file",
                 mcp = shape == "mcp" || shape == "external-mcp";
      const bool structured = file || mcp, started = shape == "file-started";
      store.save({{"id", session},
                  {"threadId", "thread"},
                  {"projectId", "project"},
                  {"external", external},
                  {"state", "closed"}});
      Json item = {{"id", "item"}, {"type", command ? "commandExecution" : "agentMessage"}};
      item[command ? "aggregatedOutput" : "text"] = text;
      if (command) {
        item["status"] = "completed";
        item["command"] = "printf original";
        item["exitCode"] = 0;
      }
      if (file)
        item = {
            {"id", "item"},
            {"type", "fileChange"},
            {"status", "completed"},
            {"changes", Json::array({{{"path", "original.txt"},
                                      {"kind", {{"type", "update"}, {"move_path", "renamed.txt"}}},
                                      {"diff", text}}})}};
      if (mcp)
        item = {{"id", "item"},
                {"type", "mcpToolCall"},
                {"status", "completed"},
                {"server", "original-server"},
                {"tool", "original-tool"},
                {"durationMs", 5},
                {"error", nullptr},
                {"arguments", {{"query", "original query"}}},
                {"result", {{"content", Json::array({{{"type", "text"}, {"text", text}}})}}}};
      entry = {{"turnId", "turn"}, {"completedAtMs", 1}, {"item", item}};
      if (started)
        item["status"] = "inProgress";
      const auto event =
          external ? store.external_item(session, "turn", item)
                   : ((command || structured)
                          ? store.event(session, started ? "item/started" : "item/completed",
                                        {{"turnId", "turn"}, {"item", item}})
                          : store.event(session, "item/agentMessage/delta",
                                        {{"turnId", "turn"}, {"itemId", "item"}, {"delta", text}}));
      for (int64_t offset = 0;;) {
        const auto page = store.content(session, event.at("seq"), offset);
        original_body += page.at("text").get<std::string>();
        if (!page.at("more").get<bool>())
          break;
        offset = page.at("nextOffset");
      }
      if (started) {
        auto unfinished = entry;
        unfinished["item"]["status"] = "inProgress";
        rejects_source(
            [&] { store.history_source_register(session, event.at("seq"), origin, unfinished); },
            "CONTENT_UNAVAILABLE");
        auto changed = entry;
        changed["item"]["changes"][0]["diff"] = "different executed diff";
        rejects_source(
            [&] { store.history_source_register(session, event.at("seq"), origin, changed); },
            "CONTENT_UNAVAILABLE");
      }
      reference =
          store.history_source_register(session, event.at("seq"), origin, entry).at("reference");
      const Json witness = {
          {"session", session}, {"seq", event.at("seq")}, {"origin", origin}, {"entry", entry}};
      const auto before = store.history_budget(), history = store.history(session);
      if (structured) {
        auto changed = witness;
        changed["entry"]["item"]["unexpected"] = "changed content";
        rejects_source([&] { store.history_cache_compact(changed); }, "CONTENT_UNAVAILABLE");
        if (store.history_budget() != before || store.history(session) != history)
          throw std::runtime_error("Changed structured source authorized eviction");
      }

      if (store.history_cache_compact().at("reclaimedBytes") != 0)
        throw std::runtime_error("Inline cache eviction requires fresh source verification");
      sqlite3 *db = nullptr;
      if (sqlite3_open((dir / "agent.db").u8string().c_str(), &db) != SQLITE_OK)
        throw std::runtime_error("Open inline cache fixture");
      if (sqlite3_exec(db,
                       "CREATE TRIGGER fail_proof BEFORE UPDATE OF recovery ON history "
                       "WHEN OLD.recovery IS NULL AND NEW.recovery IS NOT NULL BEGIN "
                       "SELECT RAISE(ABORT,'injected proof restoration failure'); END",
                       nullptr, nullptr, nullptr) != SQLITE_OK)
        throw std::runtime_error("Inject inline cache proof failure");
      rejects_source([&] { store.history_cache_compact(witness); }, "STORAGE_ERROR");
      if (store.history_budget() != before || store.history(session) != history ||
          store.history_reference(session, event.at("seq")) != reference)
        throw std::runtime_error("Inline eviction failure changed original body, proof or budget");
      sqlite3_exec(db, "DROP TRIGGER fail_proof", nullptr, nullptr, nullptr);
      sqlite3_close(db);
      store.history_reserve(session, 65536, 16);
      if (store.history_cache_compact(witness).at("reclaimedBytes") != 0)
        throw std::runtime_error("Inline eviction bypassed a pending promise");
      store.history_release(session);
      const auto result = store.history_cache_compact(witness);
      budget = store.history_budget();
      if (result.at("reclaimedBytes") <= 0 || result.at("cacheBytes") != 0 ||
          budget.at("global").at("bytes").get<int64_t>() !=
              before.at("global").at("bytes").get<int64_t>() -
                  result.at("reclaimedBytes").get<int64_t>() ||
          budget.at("global").at("records") != before.at("global").at("records"))
        throw std::runtime_error(
            "Inline descriptor rewrite misaccounted reclaimed bytes or records");
      if (command || structured) {
        auto retained = store.history(session).at("events").at(0).at("data").at("item");
        auto expected = item;
        if (command)
          expected["aggregatedOutput"] = "";
        if (file)
          expected["changes"][0]["diff"] = "";
        if (mcp) {
          expected["arguments"] = nullptr;
          expected["result"] = nullptr;
        }
        if (retained != expected)
          throw std::runtime_error("Inline eviction removed non-body tool metadata");
        std::string record;
        for (int64_t offset = 0;;) {
          const auto page =
              store.history_recovered_content(session, reference, origin, entry, offset, "", true);
          record += page.at("text").get<std::string>();
          if (!page.at("more").get<bool>())
            break;
          offset = page.at("nextOffset");
        }
        if (Json::parse(record) != item)
          throw std::runtime_error("Tool lookup did not reconstruct the complete original item");
      }
      rejects_source([&] { store.history_content(session, reference, 0); }, "CONTENT_UNAVAILABLE");
      if (store.history_source_recover(session, event.at("seq"), origin, entry) != original_body ||
          store.history_reference(session, event.at("seq")) != reference)
        throw std::runtime_error("Inline eviction lost original source content identity");
      if (store.history_cache_compact(witness).at("reclaimedBytes") != 0)
        throw std::runtime_error("Inline descriptor was evicted twice");
      if (std::string(kind) == "stream") {
        const auto late = store.event(session, "item/agentMessage/delta",
                                      {{"turnId", "turn"}, {"itemId", "item"}, {"delta", "late"}});
        if (late.at("seq") == event.at("seq") ||
            store.history_reference(session, event.at("seq")) != reference)
          throw std::runtime_error("Late delta overwrote the evicted inline prefix");
        budget = store.history_budget();
      }
    }
    Store reopened(dir.u8string(), false);
    if (reopened.history_budget() != budget ||
        reopened.history_reference(session, reference.at("seq")) != reference ||
        reopened.history_source_recover(session, reference.at("seq"), origin, entry) !=
            original_body)
      throw std::runtime_error("Inline eviction did not survive Store restart");
  }
}
void recovered_page_cases() {
  const auto root = std::filesystem::temp_directory_path() / ("coc-recovered-page-" + uuid());
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{root};
  seed_reader(root);
}
void projection_cases() {
  const auto path = std::filesystem::temp_directory_path() / ("coc-projection-" + uuid());
  struct Cleanup {
    std::filesystem::path path;
    ~Cleanup() { std::filesystem::remove_all(path); }
  } cleanup{path};
  Store store(path.u8string());
  const std::string session = "host~projection";
  store.save({{"id", session}});
  const Json samples = Json::array(
      {{{"item", {{"id", "agent"}, {"type", "agentMessage"}, {"text", "你好🙂"}}},
        {"text", "你好🙂"}},
       {{"item",
         {{"id", "user"},
          {"type", "userMessage"},
          {"content", Json::array({{{"type", "text"}, {"text", "一"}},
                                   {{"type", "image"}, {"url", "image"}},
                                   {{"type", "text"}, {"text", "二"}}})}}},
        {"text", "一二"}},
       {{"item",
         {{"id", "tool"},
          {"type", "commandExecution"},
          {"status", "completed"},
          {"env", {{"SECRET", "never publish"}}},
          {"token", "never publish"}}},
        {"text",
         R"({"env":{},"id":"tool","status":"completed","token":"[redacted]","type":"commandExecution"})"}}});
  for (const auto &sample : samples) {
    const auto projected = project_history_item(sample.at("item"), "turn");
    if (projected.text != sample.at("text"))
      throw std::runtime_error("Versioned projection changed established content bytes");
    const auto event = store.external_item(session, "turn", sample.at("item"));
    const auto reference = store.history_reference(session, event.at("seq"));
    if (!history_text_matches(recover_history_text(event, sample.at("item"), "external-v1"),
                              reference))
      throw std::runtime_error("Reconstruction differs from actual stored content");
    if (!store.external_item(session, "turn", sample.at("item")).is_null())
      throw std::runtime_error("Projection changed deduplication fingerprint");
  }
  Json item = {{"id", "current"}, {"type", "agentMessage"}, {"text", "原正文🙂"}};
  const auto event = store.external_item(session, "turn", item);
  const auto reference = store.history_reference(session, event.at("seq"));
  auto wrong_reference = reference;
  wrong_reference["revision"] = reference.at("revision").get<int64_t>() + 1;
  bool wrong_revision_rejected = false;
  try {
    recover_history_content(event, item, "external-v1", wrong_reference);
  } catch (const Error &error) {
    wrong_revision_rejected = error.code == "CONTENT_UNAVAILABLE";
  }
  if (!wrong_revision_rejected)
    throw std::runtime_error("Matching bytes cannot authorize a different history revision");
  item["futureMetadata"] = "new metadata";
  if (!history_text_matches(recover_history_text(event, item, "external-v1"), reference))
    throw std::runtime_error("Non-body metadata changes should not prevent exact body recovery");
  item["text"] = "原正文🙂追加输出";
  if (recover_history_content(event, item, "external-v1", reference) != "原正文🙂")
    throw std::runtime_error("A verified old text prefix should remain recoverable after append");
  item["text"] = "新正文🙂";
  if (history_text_matches(recover_history_text(event, item, "external-v1"), reference))
    throw std::runtime_error("Changed body must not satisfy the old reference");
  bool changed_rejected = false;
  try {
    recover_history_content(event, item, "external-v1", reference);
  } catch (const Error &error) {
    changed_rejected = error.code == "CONTENT_UNAVAILABLE";
  }
  if (!changed_rejected)
    throw std::runtime_error("Changed content escaped old-reference validation");

  for (const auto *projection : {"event-v1", "external-v1"}) {
    item["id"] = "wrong";
    bool rejected = false;
    try {
      recover_history_text(event, item, projection);
    } catch (const Error &error) {
      rejected = error.code == "CONTENT_UNAVAILABLE";
    }
    if (!rejected)
      throw std::runtime_error("Wrong item accepted during reconstruction");
  }
  bool rejected = false;
  try {
    project_history_item(item, "turn", 2);
  } catch (const Error &error) {
    rejected = error.code == "CONTENT_UNAVAILABLE";
  }
  if (!rejected)
    throw std::runtime_error("Unknown projection version accepted");
  const Json tool = {{"id", "ordinary"},
                     {"type", "commandExecution"},
                     {"status", "completed"},
                     {"aggregatedOutput", "output🙂"}};
  const auto tool_event =
      store.event(session, "item/completed", {{"turnId", "turn"}, {"item", tool}});
  if (!history_text_matches(recover_history_text(tool_event, tool, "event-v1"),
                            store.history_reference(session, tool_event.at("seq"))))
    throw std::runtime_error("Ordinary command body projection differs from Store::content");
  auto complete_tool = tool;
  complete_tool["aggregatedOutput"] = "early\noutput🙂\nlater";
  const auto tool_reference = store.history_reference(session, tool_event.at("seq"));
  if (recover_history_content(tool_event, complete_tool, "event-v1", tool_reference, 6) !=
      "output🙂")
    throw std::runtime_error("A registered byte span must recover the original stream body");
  for (const size_t offset : {size_t(5), size_t(7), std::numeric_limits<size_t>::max()}) {
    bool rejected_span = false;
    try {
      recover_history_content(tool_event, complete_tool, "event-v1", tool_reference, offset);
    } catch (const Error &error) {
      rejected_span = error.code == "CONTENT_UNAVAILABLE";
    }
    if (!rejected_span)
      throw std::runtime_error("Invalid source span accepted");
  }

  const Json patch = {{"id", "patch"},
                      {"type", "fileChange"},
                      {"status", "completed"},
                      {"changes", Json::array({{{"path", "a"}, {"diff", "你好"}}})}};
  const auto patch_event =
      store.event(session, "item/completed", {{"turnId", "turn"}, {"item", patch}});
  if (!history_text_matches(recover_history_text(patch_event, patch, "event-v1"),
                            store.history_reference(session, patch_event.at("seq"))))
    throw std::runtime_error("Whole-event content must retain original envelope metadata");
  auto persisted_patch = patch;
  persisted_patch["startedAtMs"] = 100;
  persisted_patch["completedAtMs"] = 200;
  const auto patch_reference = store.history_reference(session, patch_event.at("seq"));
  if (!history_text_matches(recover_history_text(patch_event, persisted_patch, "event-v1"),
                            patch_reference))
    throw std::runtime_error(
        "Added producer timestamps must not prevent exact old-content recovery");
  persisted_patch["changes"][0]["diff"] = "different file content";
  if (history_text_matches(recover_history_text(patch_event, persisted_patch, "event-v1"),
                           patch_reference))
    throw std::runtime_error("Metadata normalization must not hide changed file content");
  auto timed_patch = patch;
  timed_patch["startedAtMs"] = 100;
  const auto timed_event =
      store.event(session, "item/completed", {{"turnId", "turn"}, {"item", timed_patch}});
  const auto timed_reference = store.history_reference(session, timed_event.at("seq"));
  timed_patch["startedAtMs"] = 101;
  if (history_text_matches(recover_history_text(timed_event, timed_patch, "event-v1"),
                           timed_reference))
    throw std::runtime_error("An originally retained timestamp must not be silently changed");
}
void read_case(const std::string &thread, const std::string &item, size_t limit,
               const std::string &expected, bool bound = false) {
  asio::io_context io;
  const auto root = std::filesystem::temp_directory_path() / ("coc-source-read-" + uuid());
  const auto cwd = bound ? root.u8string() : std::filesystem::current_path().u8string();
  const auto home = root / ".codex";
  if (bound) {
    std::filesystem::create_directories(home);
    std::ofstream(home / "session.jsonl") << "initial";
  }
  bool finished = false;
  int callbacks = 0;
  Json result, failure;
  std::shared_ptr<CodexProcess> process;
  asio::steady_timer deadline(io, std::chrono::seconds(5));
  auto done = [&](Json value, Json error) {
    ++callbacks;
    if (finished)
      throw std::runtime_error("History completion delivered twice");
    finished = true;
    result = value;
    failure = error;
    deadline.cancel();
    process->close();
  };
  process = std::make_shared<CodexProcess>(
      io,
      Json{{"codexPath",
#ifdef _WIN32
            COC_HISTORY_TEST_NODE
#else
            "node"
#endif
           },
           {"codexArgs",
            Json::array({std::string(COC_SOURCE_DIR) + "/tests/fixtures/history-source-peer.mjs"})},
           {"sandbox", "read-only"}},
      cwd, [](Json) {},
      [&] {
        if (!finished)
          done(nullptr, {{"code", "PROCESS_EXIT"}});
      },
      CodexProcessRole::reader);
  deadline.async_wait([&](auto error) {
    if (!error && !finished)
      done(nullptr, {{"code", "TIMEOUT"}});
  });
  process->start();
  process->initialize([&](Json, Json error) {
    if (!error.is_null()) {
      done(nullptr, error);
      return;
    }
    if (bound)
      read_history_source(process, home, thread, cwd, "turn", item, limit, done,
                          thread == "wrong-origin" ? Json{{"environment", "wrong"}} : Json());
    else
      read_history_item(process, thread, cwd, "turn", item, limit, done);
  });
  io.run();
  if (bound) {
    std::filesystem::remove_all(root);
    if (failure.is_null()) {
      if (result.at("origin").at("environment").get<std::string>().size() != 64)
        throw std::runtime_error("Missing source identity");
      result = result.at("entry").get<Json>();
    }
  }
  const auto code = failure.is_null() ? "" : failure.value("code", "UNKNOWN");
  if (!finished || callbacks != 1 || code != expected)
    throw std::runtime_error("History source case " + thread + "/" + item + ": " + code);
  if (expected.empty() && (result.at("turnId") != "turn" || result.at("item").at("id") != item ||
                           result.at("item").at("text") != "你好🙂"))
    throw std::runtime_error("Persisted item changed");
}
} // namespace
int main(int argc, char **argv) {
  try {
    if (argc == 3 &&
        (std::string(argv[1]) == "--seed-reader" || std::string(argv[1]) == "--seed-unprepared" ||
         std::string(argv[1]) == "--seed-inline" || std::string(argv[1]) == "--seed-file" ||
         std::string(argv[1]) == "--seed-file-started")) {
      std::cout << seed_reader(std::filesystem::canonical(argv[2]),
                               std::string(argv[1]) == "--seed-reader",
                               std::string(argv[1]) == "--seed-inline",
                               std::string(argv[1]) == "--seed-file" ||
                                   std::string(argv[1]) == "--seed-file-started",
                               std::string(argv[1]) == "--seed-file-started")
                       .dump()
                << '\n';
      return 0;
    }
    over_limit_inline_cache_case();
    bounded_recovery_metadata_case();
    inline_cache_cases();
    evicted_prefix_cases();
    cache_fifo_cases();
    runtime_recovery_cases();
    candidate_scan_cases();
    recovered_page_cases();
    origin_cases();
    durable_source_cases();
    projection_cases();
    read_case("normal", "ok", 4096, "");
    for (const auto *thread : {"normal", "source-append", "source-archive"})
      read_case(thread, "ok", 4096, "", true);
    read_case("source-replace", "ok", 4096, "DELIVERY_STATE_MISMATCH", true);
    read_case("wrong-origin", "ok", 4096, "DELIVERY_STATE_MISMATCH", true);
    read_case("no-path", "ok", 4096, "CONTENT_UNAVAILABLE", true);
    read_case("foreign", "ok", 4096, "FORBIDDEN");
    read_case("wrong-thread", "ok", 4096, "FORBIDDEN");
    read_case("rebound", "ok", 4096, "FORBIDDEN");
    read_case("legacy", "ok", 4096, "EXTERNAL_HISTORY_UNSUPPORTED");
    read_case("missing-mode", "ok", 4096, "EXTERNAL_HISTORY_UNSUPPORTED");
    read_case("unknown-mode", "ok", 4096, "EXTERNAL_HISTORY_UNSUPPORTED");
    read_case("bad-metadata", "ok", 4096, "INVALID_FRAME");
    read_case("changed-mode", "ok", 4096, "EXTERNAL_HISTORY_UNSUPPORTED");
    read_case("normal", "", 4096, "INVALID_REQUEST");
    read_case("normal", "missing", 4096, "CONTENT_UNAVAILABLE");
    for (const auto *item : {"wrong-turn", "wrong-item", "duplicate", "malformed"})
      read_case("normal", item, 4096, "INVALID_FRAME");
    read_case("normal", "ok", 1, "BACKPRESSURE");
    read_case("normal", "ok", 0, "INVALID_REQUEST");
    read_case("normal", "ok", 1024 * 1024 + 1, "INVALID_REQUEST");
    read_case("normal", "unsupported", 4096, "CODEX_ERROR");
    std::cout << "PASS: bounded read-only history source, identities, project revalidation, "
                 "missing/unsupported items and read limits\n";
    return 0;
  } catch (const std::exception &error) {
    std::cerr << "FAIL: " << error.what() << '\n';
    return 1;
  }
}
