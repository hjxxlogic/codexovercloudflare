#include "coc/common.hpp"
#include <algorithm>
#include <chrono>
#include <fcntl.h>
#include <fstream>
#include <openssl/rand.h>
#include <regex>
#include <set>
#ifndef _WIN32
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#else
#include "coc/windows.hpp"
#endif
namespace coc {
#ifndef _WIN32
PrivateLock::PrivateLock(const std::filesystem::path &path) {
  auto parent = path.parent_path();
  if (!parent.empty() && !std::filesystem::exists(parent)) {
    std::filesystem::create_directories(parent);
    chmod(parent.c_str(), 0700);
  }
  fd_ = open((path.string() + ".lock").c_str(), O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (fd_ < 0)
    throw Error("CONFIG_ERROR", "Cannot open configuration lock");
  if (flock(fd_, LOCK_EX | LOCK_NB) != 0) {
    close(fd_);
    fd_ = -1;
    throw Error("CONFIG_BUSY", "Another credential update is in progress");
  }
}
PrivateLock::~PrivateLock() {
  if (fd_ >= 0)
    close(fd_);
}

#else
PrivateLock::PrivateLock(const std::filesystem::path &path) {
  if (!path.parent_path().empty())
    std::filesystem::create_directories(path.parent_path());
  handle_ = private_file(path.wstring() + L".lock", GENERIC_READ | GENERIC_WRITE, 0, OPEN_ALWAYS);
  if (handle_ == INVALID_HANDLE_VALUE)
    throw Error("CONFIG_BUSY", "Cannot acquire private configuration lock");
}
PrivateLock::~PrivateLock() { CloseHandle(handle_); }
#endif

Json error_data(const std::exception &e) {
  auto p = dynamic_cast<const Error *>(&e);
  return {{"code", p ? p->code : "INTERNAL_ERROR"},
          {"message", p ? e.what() : "Local operation failed"}};
}
int64_t now() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::system_clock::now().time_since_epoch())
      .count();
}
std::string uuid() {
  unsigned char b[16];
  if (RAND_bytes(b, 16) != 1)
    throw Error("RANDOM_FAILED", "Secure random failed");
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const char *h = "0123456789abcdef";
  std::string s;
  for (int i = 0; i < 16; i++) {
    if (i == 4 || i == 6 || i == 8 || i == 10)
      s += '-';
    s += h[b[i] >> 4];
    s += h[b[i] & 15];
  }
  return s;
}
bool valid_id(const std::string &s) {
  return std::regex_match(s, std::regex("[a-zA-Z0-9_-]{1,100}"));
}
std::string id_key(const Json &id) { return id.is_string() ? id.get<std::string>() : id.dump(); }
Json read_json(const std::filesystem::path &p) {
  std::ifstream f(p);
  if (!f)
    throw Error("CONFIG_ERROR", "Cannot open configuration: " + p.u8string());
  Json j;
  f >> j;
  return j;
}
#ifndef _WIN32
void save_private_text(const std::filesystem::path &p, const std::string &text, bool exclusive) {
  auto parent = p.parent_path();
  if (!parent.empty() && !std::filesystem::exists(parent)) {
    std::filesystem::create_directories(parent);
    chmod(parent.c_str(), 0700);
  }
  auto directory = parent.empty() ? std::filesystem::path(".") : parent;
  int dirfd = open(directory.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dirfd < 0)
    throw Error("CONFIG_ERROR", "Cannot open configuration directory");
  const auto temporary = p.string() + ".tmp-" + uuid();
  int fd = -1;
  bool directory_locked = false;
  try {
    // Serialize actual replacements in this directory, including across threads
    // and processes, before reclaiming this target's abandoned private files.
    // No lock file is added to bounded receipt directories.
    int acquired;
    do {
      acquired = flock(dirfd, LOCK_EX | LOCK_NB);
    } while (acquired != 0 && errno == EINTR);
    if (acquired != 0)
      throw Error("CONFIG_BUSY", "Another private replacement is in progress");
    directory_locked = true;
    const auto prefix = p.filename().string() + ".tmp-";
    static const std::regex temporary_id(
        "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
    bool removed = false;
    for (const auto &entry : std::filesystem::directory_iterator(directory)) {
      const auto name = entry.path().filename().string();
      if (name.compare(0, prefix.size(), prefix) != 0 ||
          !std::regex_match(name.substr(prefix.size()), temporary_id))
        continue;
      struct stat abandoned {};
      if (fstatat(dirfd, name.c_str(), &abandoned, AT_SYMLINK_NOFOLLOW) != 0 ||
          !S_ISREG(abandoned.st_mode) || abandoned.st_uid != geteuid())
        throw Error("CONFIG_ERROR", "Abandoned private replacement must be an owned regular file");
      if (unlinkat(dirfd, name.c_str(), 0) != 0)
        throw Error("CONFIG_ERROR", "Cannot reclaim abandoned private replacement");
      removed = true;
    }
    if (removed && fsync(dirfd) != 0)
      throw Error("CONFIG_ERROR", "Cannot persist private replacement cleanup");
    struct stat existing {};
    if (lstat(p.c_str(), &existing) == 0 && !S_ISREG(existing.st_mode))
      throw Error("CONFIG_ERROR", "Configuration must be a regular file");
    fd = open(temporary.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0)
      throw Error("CONFIG_ERROR", "Cannot create private configuration");
    if (fchmod(fd, 0600) != 0)
      throw Error("CONFIG_ERROR", "Cannot set private configuration permissions");
    size_t offset = 0;
    while (offset < text.size()) {
      auto count = write(fd, text.data() + offset, text.size() - offset);
      if (count < 0 && errno == EINTR)
        continue;
      if (count <= 0)
        throw Error("CONFIG_ERROR", "Configuration write failed");
      offset += count;
    }
    if (fsync(fd) != 0)
      throw Error("CONFIG_ERROR", "Configuration sync failed");
    close(fd);
    fd = -1;
    if (exclusive) {
      if (link(temporary.c_str(), p.c_str()) != 0)
        throw Error("CONFIG_ERROR", "Configuration already exists or cannot be published");
      unlink(temporary.c_str());
    } else if (rename(temporary.c_str(), p.c_str()) != 0)
      throw Error("CONFIG_ERROR", "Configuration replacement failed");
    if (fsync(dirfd) != 0)
      throw Error("CONFIG_ERROR", "Configuration directory sync failed");
    flock(dirfd, LOCK_UN);
    directory_locked = false;
    close(dirfd);
  } catch (...) {
    if (fd >= 0)
      close(fd);
    if (directory_locked)
      flock(dirfd, LOCK_UN);
    close(dirfd);
    unlink(temporary.c_str());
    throw;
  }
}
#else
void save_private_text(const std::filesystem::path &path, const std::string &text, bool exclusive) {
  if (!path.parent_path().empty())
    std::filesystem::create_directories(path.parent_path());
  auto temporary = path.wstring() + L".tmp-" + wide(uuid());
  WinHandle file(private_file(temporary, GENERIC_WRITE, 0, CREATE_NEW));
  if (!file)
    throw Error("CONFIG_ERROR", "Cannot create private configuration");
  try {
    DWORD count = 0;
    if (!WriteFile(file.get(), text.data(), DWORD(text.size()), &count, nullptr) ||
        count != text.size() || !FlushFileBuffers(file.get()))
      throw Error("CONFIG_ERROR", "Cannot persist private configuration");
    file.reset();
    auto attributes = GetFileAttributesW(path.c_str());
    if (attributes != INVALID_FILE_ATTRIBUTES &&
        (attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)))
      throw Error("CONFIG_ERROR", "Configuration must be a regular file");
    if (!MoveFileExW(temporary.c_str(), path.c_str(),
                     MOVEFILE_WRITE_THROUGH | (exclusive ? 0 : MOVEFILE_REPLACE_EXISTING)))
      throw Error("CONFIG_ERROR", "Configuration exists or cannot be replaced");
  } catch (...) {
    file.reset();
    DeleteFileW(temporary.c_str());
    throw;
  }
}
#endif

void save_private(const std::filesystem::path &path, const Json &data, bool exclusive) {
  save_private_text(path, data.dump(2) + "\n", exclusive);
}

Url relay_url(std::string s) {
  std::smatch m;
  static const std::regex re(
      R"(^(https?)://(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(:([0-9]{1,5}))?/?$)");
  if (!std::regex_match(s, m, re))
    throw Error("INVALID_RELAY", "Relay must be an HTTPS origin (HTTP only on loopback)");
  Url u;
  u.tls = m[1] == "https";
  u.authority = m[2].str() + m[3].str();
  u.host = m[2];
  if (u.host.front() == '[')
    u.host = u.host.substr(1, u.host.size() - 2);
  u.port = m[4].matched ? m[4].str() : (u.tls ? "443" : "80");
  if (std::stoi(u.port) < 1 || std::stoi(u.port) > 65535 ||
      (!u.tls && u.host != "localhost" && u.host != "127.0.0.1" && u.host != "::1"))
    throw Error("INVALID_RELAY", "Insecure relay rejected");
  u.origin = std::string(u.tls ? "https://" : "http://") + u.authority;
  return u;
}
std::string wake_url(const Json &value) {
  if (!value.is_string())
    throw Error("CONFIG_ERROR", "wakeUrl must be a string");
  const auto text = value.get<std::string>();
  if (text.empty())
    return text;
  std::smatch match;
  static const std::regex pattern(
      R"(^(https?://(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(:[0-9]{1,5})?)([/?][^\s\\#]*)?$)");
  if (text.size() > 2048 || !std::regex_match(text, match, pattern))
    throw Error("CONFIG_ERROR", "Invalid wakeUrl");
  try {
    relay_url(match[1]);
  } catch (const Error &) {
    throw Error("CONFIG_ERROR", "wakeUrl requires HTTPS (HTTP only on loopback)");
  }
  return text;
}
Json access_emails(const Json &value) {
  if (!value.is_array())
    throw Error("CONFIG_ERROR", "accessEmails requires an array of email addresses");
  static const std::regex pattern(
      R"(^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$)");
  std::set<std::string> emails;
  for (const auto &entry : value) {
    if (!entry.is_string())
      throw Error("CONFIG_ERROR", "Invalid accessEmails address");
    auto email = entry.get<std::string>();
    if (email.size() > 254 || !std::regex_match(email, pattern))
      throw Error("CONFIG_ERROR", "Invalid accessEmails address");
    const auto at = email.rfind('@');
    std::transform(email.begin() + at + 1, email.end(), email.begin() + at + 1,
                   [](unsigned char c) { return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c; });
    emails.insert(email);
  }
  return Json(emails);
}
namespace {
std::string trim_text(const std::string &text) {
  size_t first = text.size(), last = 0;
  for (size_t i = 0; i < text.size();) {
    const auto begin = i;
    unsigned char leading = text[i++];
    uint32_t point = leading;
    int count = leading < 0x80 ? 0 : leading < 0xe0 ? 1 : leading < 0xf0 ? 2 : 3;
    if (count) {
      point &= (1u << (6 - count)) - 1;
      for (int n = 0; n < count && i < text.size(); ++n)
        point = (point << 6) | (static_cast<unsigned char>(text[i++]) & 63);
    }
    const bool space = (point >= 9 && point <= 13) || point == 32 || point == 160 ||
                       point == 5760 || (point >= 8192 && point <= 8202) || point == 8232 ||
                       point == 8233 || point == 8239 || point == 8287 || point == 12288 ||
                       point == 65279;
    if (!space) {
      first = std::min(first, begin);
      last = i;
    }
  }
  return last ? text.substr(first, last - first) : "";
}
size_t utf16_length(const std::string &text) {
  size_t units = 0;
  for (unsigned char c : text)
    if ((c & 0xc0) != 0x80)
      units += (c >= 0xf0 ? 2 : 1);
  return units;
}
} // namespace
std::string display_name(const Json &value) {
  if (!value.is_string())
    throw Error("CONFIG_ERROR", "displayName must be a string");
  auto name = trim_text(value.get<std::string>());
  if (name.empty() || utf16_length(name) > 100 ||
      std::any_of(name.begin(), name.end(), [](unsigned char c) { return c < 32 || c == 127; }))
    throw Error("CONFIG_ERROR", "displayName requires 1-100 characters without control characters");
  return name;
}
Json history_storage_config(Json value) {
  Json defaults = {{"maxBytes", 268435456},       {"maxSessionBytes", 67108864},
                   {"maxRecords", 250000},        {"maxSessionRecords", 64000},
                   {"maxSessions", 1024},         {"minFreeDiskBytes", 536870912},
                   {"readPageMaxBytes", 1048576}, {"readConcurrency", 2},
                   {"cacheMaxBytes", 67108864},   {"cacheMaxSessionBytes", 16777216},
                   {"cacheTargetPercent", 80},    {"writeWindowBytes", 1048576},
                   {"writeWindowRecords", 256},   {"retainedRecords", 0},
                   {"retentionSeconds", 604800},  {"cleanupThresholdPercent", 80},
                   {"cleanupTargetPercent", 60},  {"storageMaxBytes", 268435456}};
  if (!value.is_object())
    throw Error("CONFIG_ERROR", "historyStorage must be an object");
  for (auto it = value.begin(); it != value.end(); ++it) {
    if (!defaults.contains(it.key()) || !it.value().is_number_integer() ||
        it.value() < ((it.key() == "cacheMaxBytes" || it.key() == "cacheMaxSessionBytes" ||
                       it.key() == "retainedRecords")
                          ? 0
                          : 1) ||
        it.value() > 9007199254740991LL)
      throw Error("CONFIG_ERROR", "Invalid historyStorage field: " + it.key());
    defaults[it.key()] = it.value();
  }
  if (!value.contains("writeWindowBytes"))
    defaults["writeWindowBytes"] =
        std::min(int64_t(1048576), defaults.at("maxSessionBytes").get<int64_t>());
  if (!value.contains("writeWindowRecords"))
    defaults["writeWindowRecords"] =
        std::min(int64_t(256), defaults.at("maxSessionRecords").get<int64_t>());
  if (defaults["writeWindowBytes"] > defaults["maxSessionBytes"] ||
      defaults["writeWindowRecords"] > defaults["maxSessionRecords"])
    throw Error("CONFIG_ERROR", "History write window exceeds session limits");
  if (!value.contains("cacheMaxBytes"))
    defaults["cacheMaxBytes"] = std::min(int64_t(67108864), defaults.at("maxBytes").get<int64_t>());
  if (!value.contains("cacheMaxSessionBytes"))
    defaults["cacheMaxSessionBytes"] =
        std::min({int64_t(16777216), defaults.at("maxSessionBytes").get<int64_t>(),
                  defaults.at("cacheMaxBytes").get<int64_t>()});
  if (defaults["cacheMaxBytes"] > defaults["maxBytes"] ||
      defaults["cacheMaxSessionBytes"] > defaults["maxSessionBytes"] ||
      defaults["cacheMaxSessionBytes"] > defaults["cacheMaxBytes"] ||
      defaults["cacheTargetPercent"] > 100)
    throw Error("CONFIG_ERROR", "Invalid history cache limits");
  if (defaults["retentionSeconds"] > 604800 || defaults["cleanupThresholdPercent"] > 100 ||
      defaults["cleanupTargetPercent"] >= defaults["cleanupThresholdPercent"])
    throw Error("CONFIG_ERROR", "Invalid history retention limits");
  if (defaults["maxSessionBytes"] > defaults["maxBytes"] ||
      defaults["maxSessionRecords"] > defaults["maxRecords"])
    throw Error("CONFIG_ERROR", "Session history limits exceed global limits");
  if (defaults["readPageMaxBytes"] > 1048576 || defaults["readConcurrency"] > 4)
    throw Error("CONFIG_ERROR", "History recovery limits exceed bounded reader capacity");
  return defaults;
}
Json agent_config(Json c) {
  bool persisted_projects = false;
  if (c.contains("dataDir") && c["dataDir"].is_string()) {
    auto catalog = std::filesystem::u8path(c["dataDir"].get<std::string>()) / "projects.json";
    if (std::filesystem::exists(catalog)) {
      c["projects"] = read_json(catalog).at("projects");
      persisted_projects = true;
    }
  }

  if (!c.is_object())
    throw Error("CONFIG_ERROR", "Expected object");
  for (auto k : {"hostId", "token", "dataDir"})
    if (!c.contains(k) || !c[k].is_string() || c[k].get<std::string>().empty())
      throw Error("CONFIG_ERROR", std::string("Missing ") + k);
  if (!valid_id(c["hostId"]) || c["token"].get<std::string>().size() < 20)
    throw Error("CONFIG_ERROR", "Invalid device credentials");
  if (c.contains("displayName"))
    c["displayName"] = display_name(c["displayName"]);
  c["relayUrl"] = relay_url(c.value("relayUrl", "https://r.xlogic.cc")).origin;
  if (c.contains("wakeUrl"))
    c["wakeUrl"] = wake_url(c["wakeUrl"]);
  if (c.contains("accessEmails"))
    c["accessEmails"] = access_emails(c["accessEmails"]);
  if (c.contains("adminEmail") && c["adminEmail"] != "")
    c["adminEmail"] = access_emails(Json::array({c["adminEmail"]})).at(0);
  if (c.contains("vscodeWeb") && !c["vscodeWeb"].is_boolean())
    throw Error("CONFIG_ERROR", "vscodeWeb must be a boolean");
  const auto terminal = c.value("terminal", Json::object());
  if (!terminal.is_object() || !terminal.value("enabled", Json(false)).is_boolean() ||
      terminal.size() > (terminal.contains("enabled") ? 1 : 0))
    throw Error("CONFIG_ERROR", "terminal only accepts a boolean enabled field");
  c["terminal"] = {{"enabled", terminal.value("enabled", false)}};
  auto external = c.value("externalSessions", Json::object());
  if (!external.is_object() || !external.value("allowQueue", Json(false)).is_boolean() ||
      !external.value("allowApprovals", Json(false)).is_boolean())
    throw Error("CONFIG_ERROR", "External session switches must be boolean");
  for (const auto &field : {"approvalEndpoint", "approvalTokenFile"})
    if (!external.value(field, Json("")).is_string() || external.value(field, "").size() > 4096 ||
        external.value(field, "").find('\0') != std::string::npos)
      throw Error("CONFIG_ERROR", "Invalid external approval endpoint or token file");
  c["externalSessions"] = {{"allowQueue", external.value("allowQueue", false)},
                           {"allowApprovals", external.value("allowApprovals", false)},
                           {"approvalEndpoint", external.value("approvalEndpoint", "")},
                           {"approvalTokenFile", external.value("approvalTokenFile", "")}};
  c["historyStorage"] = history_storage_config(c.value("historyStorage", Json::object()));
  c["codexPath"] = c.value("codexPath", "codex");
  c["codexArgs"] = c.value("codexArgs", Json::array());
  if (c.contains("codexUseProxy"))
    throw Error("CONFIG_ERROR", "codexUseProxy is unsupported; use codexProxyMode");
  const auto mode = c.value("codexProxyMode", Json("inherit"));
  if (!mode.is_string() || (mode != "inherit" && mode != "direct" && mode != "agent"))
    throw Error("CONFIG_ERROR", "codexProxyMode must be inherit, direct or agent");
  c["codexProxyMode"] = mode;
  c["sandbox"] = c.value("sandbox", "workspace-write");
  if (c["sandbox"] != "workspace-write" && c["sandbox"] != "read-only")
    throw Error("CONFIG_ERROR", "Invalid sandbox");
  if (!c["codexArgs"].is_array())
    throw Error("CONFIG_ERROR", "codexArgs must be an array");
  for (auto &a : c["codexArgs"])
    if (!a.is_string())
      throw Error("CONFIG_ERROR", "Invalid Codex argument");
  if (!c.contains("projects") || !c["projects"].is_array())
    throw Error("CONFIG_ERROR", "projects must be an array");
  std::set<std::string> ids;
  std::vector<std::filesystem::path> roots;
  for (auto &p : c["projects"]) {
    auto id = p.at("id").get<std::string>();
    if (!valid_id(id) || !ids.insert(id).second || !p.at("name").is_string() ||
        p["name"].get<std::string>().empty() || utf16_length(p["name"].get<std::string>()) > 100)
      throw Error("CONFIG_ERROR", "Invalid project");
    auto path = std::filesystem::absolute(std::filesystem::u8path(p.at("path").get<std::string>()))
                    .lexically_normal();
    if (!persisted_projects) {
      std::error_code ec;
      const auto real = std::filesystem::weakly_canonical(path, ec);
      if (!ec)
        path = real;
      const bool exists = std::filesystem::exists(path, ec);
      if (!ec && exists && !std::filesystem::is_directory(path, ec) && !ec)
        throw Error("CONFIG_ERROR", "Project must be a directory");
    }
    for (const auto &root : roots) {
      auto prefix = [](const auto &a, const auto &b) {
        auto pair =
            std::mismatch(a.begin(), a.end(), b.begin(), b.end(), [](const auto &x, const auto &y) {
#ifdef _WIN32
              return _wcsicmp(x.c_str(), y.c_str()) == 0;
#else
          return x == y;
#endif
            });
        return pair.first == a.end();
      };
      if (prefix(root, path) || prefix(path, root))
        throw Error("CONFIG_ERROR", "Project roots must not duplicate or overlap");
    }
    roots.push_back(path);
    p["path"] = path.u8string();
  }
  c["dataDir"] = std::filesystem::absolute(std::filesystem::u8path(c["dataDir"].get<std::string>()))
                     .u8string();
  return c;
}
Json guard_cli(Json m, const std::string &cwd, const std::string &sandbox,
               const std::string &thread) {
  static const std::set<std::string> methods = {"initialize",
                                                "initialized",
                                                "thread/start",
                                                "thread/resume",
                                                "thread/read",
                                                "thread/list",
                                                "thread/loaded/list",
                                                "thread/turns/list",
                                                "thread/items/list",
                                                "thread/unsubscribe",
                                                "thread/name/set",
                                                "turn/start",
                                                "turn/steer",
                                                "turn/interrupt",
                                                "model/list",
                                                "account/read",
                                                "account/rateLimits/read",
                                                "config/read",
                                                "configRequirements/read",
                                                "permissionProfile/list",
                                                "skills/list",
                                                "mcpServerStatus/list",
                                                "plugin/list",
                                                "plugin/installed",
                                                "app/list",
                                                "app/installed",
                                                "experimentalFeature/list",
                                                "hooks/list",
                                                "account/bedrock/checkGovCloudRequirements",
                                                "collaborationMode/list"};
  if (!m.is_object())
    throw Error("INVALID_REQUEST", "Invalid RPC");
  if (!m.contains("method"))
    return m;
  auto method = m.at("method").get<std::string>();
  if (!methods.count(method))
    throw Error("UNSUPPORTED_METHOD", "Remote CLI does not support " + method);
  auto p = m.value("params", Json::object());
  if (!p.is_object())
    throw Error("INVALID_REQUEST", "Expected parameters object");
  if (p.contains("threadId") && !p["threadId"].is_null() && p["threadId"] != thread)
    throw Error("FORBIDDEN", "Thread does not belong to this session");
  if (method == "thread/resume" && thread.empty())
    throw Error("FORBIDDEN", "Cross-session history resume is not supported yet");
  if (method == "thread/start" || method == "thread/resume" || method == "turn/start") {
    if (p.contains("cwd") && !p["cwd"].is_null() && p["cwd"] != cwd)
      throw Error("FORBIDDEN", "Changing remote working directory is not allowed");
    p.erase("config");
    if (p.value("approvalsReviewer", Json()) == "user")
      p.erase("approvalsReviewer");
    if (p.contains("sandboxPolicy") && p["sandboxPolicy"].is_object()) {
      auto policy = p["sandboxPolicy"];
      bool safe =
          policy.value("type", "") == (sandbox == "read-only" ? "readOnly" : "workspaceWrite") &&
          policy.value("networkAccess", Json(false)) != true;
      if (policy.contains("writableRoots") && !policy["writableRoots"].is_null()) {
        if (!policy["writableRoots"].is_array())
          safe = false;
        else
          for (auto &r : policy["writableRoots"])
            if (r != cwd)
              safe = false;
      }
      if (safe)
        p.erase("sandboxPolicy");
    }
    for (auto k :
         {"baseInstructions", "developerInstructions", "sandboxPolicy", "approvalsReviewer"})
      if (p.contains(k) && !p[k].is_null())
        throw Error("FORBIDDEN", std::string("Remote override rejected: ") + k);
    if (p.contains("sandbox") && !p["sandbox"].is_null() && p["sandbox"] != sandbox)
      throw Error("FORBIDDEN", "Sandbox escalation rejected");
    if (p.contains("approvalPolicy") && !p["approvalPolicy"].is_null() &&
        p["approvalPolicy"] != "on-request")
      throw Error("FORBIDDEN", "Approval policy override rejected");
    p["cwd"] = cwd;
    p["approvalPolicy"] = "on-request";
    if (method != "turn/start")
      p["sandbox"] = sandbox;
  }
  if (p.contains("input") && p["input"].is_array())
    for (auto &i : p["input"])
      if (!i.is_object() || i.value("type", "") != "text")
        throw Error("UNSUPPORTED_INPUT", "Only text input is supported remotely");
  if (method == "thread/start" || method == "thread/resume" || method == "turn/start") {
    std::set<std::string> allowed =
        method == "turn/start"
            ? std::set<std::string>{"threadId", "input",  "cwd",     "approvalPolicy",
                                    "model",    "effort", "summary", "serviceTier"}
            : std::set<std::string>{"threadId", "cwd",           "sandbox",     "approvalPolicy",
                                    "model",    "modelProvider", "serviceTier", "ephemeral"};
    Json filtered = Json::object();
    for (auto &k : allowed)
      if (p.contains(k))
        filtered[k] = p[k];
    p = filtered;
  }
  m["params"] = p;
  return m;
}
Json redact(Json v) {
  static const std::regex secret("^(api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|"
                                 "password|authorization|proxy)$",
                                 std::regex::icase);
  if (v.is_array())
    for (auto &x : v)
      x = redact(x);
  else if (v.is_object())
    for (auto i = v.begin(); i != v.end(); ++i) {
      if (i.key() == "env")
        i.value() = Json::object();
      else if (i.value().is_string() && std::regex_match(i.key(), secret))
        i.value() = "[redacted]";
      else
        i.value() = redact(i.value());
    }
  return v;
}
Json delivery_allocation(const Json &value) {
  if (!value.is_object())
    throw Error("INVALID_REQUEST", "Missing receiver credit allocation");
  Json result;
  for (const auto &key : {"instance", "creditGeneration"}) {
    if (!value.contains(key) || !value.at(key).is_string() || !valid_id(value.at(key)))
      throw Error("INVALID_REQUEST", "Invalid receiver credit allocation identity");
    result[key] = value.at(key);
  }
  if (!value.contains("streamSerial") || !value.at("streamSerial").is_number_integer() ||
      value.at("streamSerial").get<int64_t>() <= 0 ||
      value.at("streamSerial").get<int64_t>() > 9007199254740991LL)
    throw Error("INVALID_REQUEST", "Invalid receiver allocation serial");
  result["streamSerial"] = value.at("streamSerial");
  return result;
}
Json command_target(const Json &value) {
  if (!value.is_object())
    throw Error("INVALID_REQUEST", "Invalid command target");
  Json result;
  for (const auto &key : {"instance", "owner", "stream"}) {
    if (!value.contains(key) || !value.at(key).is_string() || !valid_id(value.at(key)))
      throw Error("INVALID_REQUEST", "Invalid command target identity");
    result[key] = value.at(key);
  }
  if (!value.contains("controlEpoch") || !value.at("controlEpoch").is_number_integer() ||
      value.at("controlEpoch").get<int64_t>() <= 0 ||
      value.at("controlEpoch").get<int64_t>() > 9007199254740991LL ||
      !value.contains("requestId") || !value.at("requestId").is_string() ||
      value.at("requestId").get<std::string>().empty() ||
      value.at("requestId").get<std::string>().size() > 512)
    throw Error("INVALID_REQUEST", "Invalid original request target");
  result["controlEpoch"] = value.at("controlEpoch");
  result["requestId"] = value.at("requestId");
  if (value.contains("turnId")) {
    if (!value.at("turnId").is_string() || value.at("turnId").get<std::string>().empty() ||
        utf16_length(value.at("turnId")) > 200)
      throw Error("INVALID_REQUEST", "Invalid target turn");
    result["turnId"] = value.at("turnId");
  }
  return result;
}
Json web_command(Json v) {
  if (!v.is_object())
    throw Error("INVALID_REQUEST", "Invalid web command");
  std::string a = v.value("action", "");
  if (a == "sync") {
    auto n = v.value("after", Json(0));
    if (!n.is_number_integer() || n.get<int64_t>() < 0 || n.get<int64_t>() > 9007199254740991LL)
      throw Error("INVALID_REQUEST", "Invalid cursor");
    return {{"action", a}, {"after", n}};
  }
  if (!v.contains("requestId") || !v["requestId"].is_string() || !valid_id(v["requestId"]))
    throw Error("INVALID_REQUEST", "Invalid requestId");
  Json out = {{"action", a}, {"requestId", v["requestId"]}};
  if (a == "prompt" || a == "enqueue") {
    auto s = v.at("text").get<std::string>();
    s = trim_text(s);
    if (s.empty())
      throw Error("INVALID_REQUEST", "Empty prompt");
    if (utf16_length(s) > 64000)
      throw Error("INVALID_REQUEST", "Prompt exceeds limit");
    out["text"] = s;
    if (v.contains("model")) {
      if (!v["model"].is_string() ||
          !std::regex_match(v["model"].get<std::string>(),
                            std::regex("^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$")))
        throw Error("INVALID_REQUEST", "Invalid model");
      out["model"] = v["model"];
    }
  } else if (a == "queueCancel" || a == "queueRun") {
    if (!v.contains("queueId") || !v["queueId"].is_string() || !valid_id(v["queueId"]))
      throw Error("INVALID_REQUEST", "Invalid queue identity");
    out["queueId"] = v["queueId"];
    if (a == "queueRun" && v.contains("target"))
      out["target"] = command_target(v["target"]);
  } else if (a == "models") {
    if (v.contains("cursor")) {
      if (!v["cursor"].is_string() || utf16_length(v["cursor"].get<std::string>()) > 4096)
        throw Error("INVALID_REQUEST", "Invalid model cursor");
      out["cursor"] = v["cursor"];
    }
  } else if (a == "autoApproval") {
    if (!v.contains("enabled") || !v["enabled"].is_boolean())
      throw Error("INVALID_REQUEST", "Invalid automatic approval setting");
    out["enabled"] = v["enabled"];
  } else if (a == "approval") {
    auto s = v.at("approvalId").get<std::string>();
    if (s.empty() || s.size() > 200 || !v.at("allow").is_boolean())
      throw Error("INVALID_REQUEST", "Invalid approval");
    for (const auto &key : {"runtimeId", "approvalVersion"}) {
      if (!v.contains(key) || !v.at(key).is_string() || !valid_id(v.at(key)))
        throw Error("INVALID_REQUEST", "Approval requires its runtime and original version");
      out[key] = v.at(key);
    }
    out["approvalId"] = s;
    out["allow"] = v["allow"];
  } else if (a != "interrupt")
    throw Error("INVALID_REQUEST", "Unknown web command");
  if (a == "interrupt") {
    if (!v.contains("target"))
      throw Error("INVALID_REQUEST", "Interruption requires the original task identity");
    out["target"] = command_target(v.at("target"));
  }
  return out;
}
} // namespace coc
