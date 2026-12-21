#include "coc/thread_catalog.hpp"

namespace coc {
bool project_conversation(const Json &thread, const std::string &root) {
  if (!thread.is_object() || !thread.contains("cwd") || !thread.at("cwd").is_string())
    return false;
  const auto source = thread.value("source", Json());
  if (source != "cli" && source != "vscode" && source != "appServer")
    return false;
  const auto cwd = thread.at("cwd").get<std::string>();
  if (cwd.empty() || cwd.find('\0') != std::string::npos)
    return false;
  namespace fs = std::filesystem;
  auto dir = fs::u8path(cwd);
  if (!dir.is_absolute())
    return false;
  std::error_code ec;
  dir = fs::canonical(dir, ec);
  if (ec || !fs::is_directory(dir, ec))
    return false;
  const auto base = fs::canonical(fs::u8path(root), ec);
  if (ec)
    return false;
  const auto relative = dir.lexically_relative(base);
  return !relative.empty() && *relative.begin() != "..";
}

namespace {
// Codex lists attached chats only by parent. A parent and its chats can have
// different archive states. Resume inside a parent page without exposing IDs.
class Catalog : public std::enable_shared_from_this<Catalog> {
  ThreadListRequest request;
  std::string root;
  bool archived, opposite = false;
  Completion done;
  Json page, side, parents, next;
  Json rows = Json::array();
  size_t index = 0, page_start = 0;
  bool in_side = false;
  int remaining = 60;

  void finish(bool more) {
    Json cursor;
    if (more)
      cursor = Json::array({opposite, page, index, in_side, side}).dump();
    done({{"data", std::move(rows)}, {"nextCursor", cursor}}, nullptr);
  }

  void fetch(bool attached) {
    if (rows.size() >= 50 || --remaining < 0)
      return finish(true);
    Json params = {{"archived", attached ? archived : archived != opposite},
                   {"sourceKinds", Json::array({"cli", "vscode", "appServer"})},
                   {"sortKey", "updated_at"},
                   {"useStateDbOnly", true},
                   {"limit", attached ? 50 - rows.size() : 25},
                   {"cursor", attached ? side : page}};
    if (attached) {
      params["attachedToThreadId"] = parents.at(index).at("id");
    }
    request(params, [self = shared_from_this(), attached](Json result, Json error) {
      if (!error.is_null())
        return self->done(nullptr, error);
      try {
        auto &data = result.at("data");
        auto cursor = result.value("nextCursor", Json());
        if (!data.is_array() || (!cursor.is_null() && !cursor.is_string()) ||
            (!cursor.is_null() && cursor == (attached ? self->side : self->page)))
          throw std::runtime_error("Invalid page");
        if (!attached) {
          self->page_start = self->rows.size();
          self->parents = std::move(data);
          self->next = cursor;
        } else {
          for (auto &t : data)
            if (t.value("attachedToThreadId", Json()) == self->parents.at(self->index).at("id") &&
                project_conversation(t, self->root))
              self->rows.push_back(std::move(t));
          self->side = cursor;
          if (!cursor.is_null())
            return self->fetch(true);
          self->in_side = false;
          ++self->index;
        }
        self->advance();
      } catch (const std::exception &) {
        self->done(nullptr, {{"code", "INVALID_FRAME"}, {"message", "Invalid thread catalog"}});
      }
    });
  }

  void advance() {
    for (; index < parents.size(); ++index) {
      const auto &t = parents.at(index);
      if (!project_conversation(t, root)) {
        in_side = false;
        side = nullptr;
        continue;
      }
      if (rows.size() >= 50)
        return finish(true);
      if (!opposite && !in_side)
        rows.push_back(t);
      // Older app-servers omit this field and ignore the attachment filter.
      if (t.contains("attachedToThreadId")) {
        in_side = true;
        return fetch(true);
      }
    }
    index = 0;
    in_side = false;
    side = nullptr;
    page = next;
    // The opposite archive scan can follow an already populated page.
    // Earlier rows must not turn an empty parent page into a continuation.
    if (!page.is_null() && rows.size() > page_start)
      return finish(true);
    if (page.is_null()) {
      if (opposite)
        return finish(false);
      opposite = true;
    }
    fetch(false);
  }

public:
  Catalog(ThreadListRequest request, std::string root, bool archived, Completion done)
      : request(std::move(request)), root(std::move(root)), archived(archived),
        done(std::move(done)) {}
  void start(const Json &cursor) {
    if (!cursor.is_null()) {
      auto c = Json::parse(cursor.get<std::string>(), nullptr, false);
      if (!c.is_array() || c.size() != 5 || !c[0].is_boolean() ||
          !(c[1].is_null() || c[1].is_string()) || !c[2].is_number_unsigned() || c[2] > 25 ||
          !c[3].is_boolean() || !(c[4].is_null() || c[4].is_string()))
        return done(nullptr, {{"code", "INVALID_REQUEST"}, {"message", "Invalid history cursor"}});
      opposite = c[0];
      page = c[1];
      index = c[2];
      in_side = c[3];
      side = c[4];
    }
    fetch(false);
  }
};
} // namespace
void list_conversations(ThreadListRequest request, const std::string &root, bool archived,
                        const Json &cursor, Completion done) {
  std::make_shared<Catalog>(std::move(request), root, archived, std::move(done))->start(cursor);
}
} // namespace coc
