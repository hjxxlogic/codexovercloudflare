#include "coc/files.hpp"
#include "coc/credit.hpp"
#include "coc/store.hpp"
#include "coc/windows.hpp"
#include <aclapi.h>
#include <algorithm>
#include <cctype>
#include <iomanip>
#include <openssl/evp.h>
#include <sstream>
#include <winternl.h>
namespace coc {
namespace {
constexpr int64_t chunk_limit = 64 * 1024;
[[noreturn]] void failed() {
  auto code = GetLastError();
  if (code == ERROR_FILE_EXISTS || code == ERROR_ALREADY_EXISTS)
    throw Error("FILE_EXISTS", "File already exists; explicitly allow overwrite");
  if (code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND)
    throw Error("FILE_NOT_FOUND", "File or directory not found");
  if (code == ERROR_ACCESS_DENIED || code == ERROR_SHARING_VIOLATION || code == ERROR_DIRECTORY ||
      code == ERROR_CANT_ACCESS_FILE || code == 4395)
    throw Error("FORBIDDEN",
                "Workspace path is inaccessible or in use (Windows " + std::to_string(code) + ")");
  throw Error("FILE_IO",
              "Windows workspace file operation failed (Windows " + std::to_string(code) + ")");
}
// Win32 SetFileInformationByHandle rejects a non-null RootDirectory on older
// supported Windows versions. The NT interface accepts the held directory and
// a single validated filename without reopening the directory by path.
void rename_relative(HANDLE file, FILE_RENAME_INFO *rename, DWORD size) {
  using Rename = NTSTATUS(NTAPI *)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
  using ToError = ULONG(NTAPI *)(NTSTATUS);
  auto module = GetModuleHandleW(L"ntdll.dll");
  static auto set_information =
      reinterpret_cast<Rename>(GetProcAddress(module, "NtSetInformationFile"));
  static auto to_error = reinterpret_cast<ToError>(GetProcAddress(module, "RtlNtStatusToDosError"));
  if (!set_information || !to_error)
    throw Error("FILE_IO", "Windows relative rename is unavailable");
  IO_STATUS_BLOCK result{};
  const auto status =
      set_information(file, &result, rename, size, static_cast<FILE_INFORMATION_CLASS>(10));
  if (status < 0) {
    SetLastError(to_error(status));
    failed();
  }
}
std::vector<std::string> components(const std::string &path) {
  if (path.size() > 4096 || path.find('\0') != std::string::npos ||
      path.find_first_of("\\:") != std::string::npos || (!path.empty() && path.front() == '/'))
    throw Error("INVALID_PATH", "Use a forward-slash path relative to the project");
  std::vector<std::string> parts;
  std::istringstream input(path);
  std::string part;
  while (std::getline(input, part, '/')) {
    if (part.empty() || part == "." || part == ".." || part.size() > 255 || part.back() == '.' ||
        part.back() == ' ' || part.find_first_of("<>\"|?*") != std::string::npos ||
        _strnicmp(part.c_str(), ".coc-upload-", 12) == 0 ||
        std::any_of(part.begin(), part.end(), [](unsigned char c) { return c < 32; }))
      throw Error("INVALID_PATH", "Invalid Windows workspace path component");
    auto name = part.substr(0, part.find('.'));
    while (!name.empty() && name.back() == ' ')
      name.pop_back();
    std::transform(name.begin(), name.end(), name.begin(),
                   [](unsigned char c) { return char(std::toupper(c)); });
    if (name == "CON" || name == "PRN" || name == "AUX" || name == "NUL" || name == "CONIN$" ||
        name == "CONOUT$" ||
        (name.size() == 4 && (name.substr(0, 3) == "COM" || name.substr(0, 3) == "LPT") &&
         name[3] >= '0' && name[3] <= '9') ||
        ((name.rfind("COM", 0) == 0 || name.rfind("LPT", 0) == 0) &&
         (name.substr(3) == "\xc2\xb9" || name.substr(3) == "\xc2\xb2" ||
          name.substr(3) == "\xc2\xb3")))
      throw Error("INVALID_PATH", "Windows device names are forbidden");
    parts.push_back(part);
  }
  if (!path.empty() && path.back() == '/')
    throw Error("INVALID_PATH", "Remove trailing slash");
  return parts;
}
BY_HANDLE_FILE_INFORMATION information(HANDLE file) {
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(file, &info))
    failed();
  if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
    throw Error("FORBIDDEN", "Symbolic links and junctions are forbidden");
  return info;
}
uint64_t size_of(const BY_HANDLE_FILE_INFORMATION &info) {
  return (uint64_t(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
}
std::string version(HANDLE file) {
  auto info = information(file);
  FILE_BASIC_INFO basic{};
  if (!GetFileInformationByHandleEx(file, FileBasicInfo, &basic, sizeof(basic)))
    failed();
  return std::to_string(info.dwVolumeSerialNumber) + ":" + std::to_string(info.nFileIndexHigh) +
         ":" + std::to_string(info.nFileIndexLow) + ":" + std::to_string(size_of(info)) + ":" +
         std::to_string(basic.LastWriteTime.QuadPart) + ":" +
         std::to_string(basic.ChangeTime.QuadPart);
}
// Keep project directories stable against moves. Child lookup and enumeration
// use handles so write sharing cannot redirect an operation through a junction.
struct Directory {
  std::filesystem::path path;
  std::vector<WinHandle> ancestors;
  Directory(const std::string &root, const std::vector<std::string> &parts, size_t count) {
    auto absolute = std::filesystem::absolute(std::filesystem::u8path(root)).lexically_normal();
    if (!absolute.has_root_name() || absolute.root_name().wstring().size() != 2)
      throw Error("FORBIDDEN", "Windows workspace requires a local drive");
    path = absolute.root_path();
    auto hold = [&](bool project_directory) {
      auto access = FILE_READ_ATTRIBUTES | (project_directory ? FILE_LIST_DIRECTORY : 0);
      auto share = FILE_SHARE_READ | FILE_SHARE_WRITE | (project_directory ? 0 : FILE_SHARE_DELETE);
      WinHandle handle(CreateFileW(path.c_str(), access, share, nullptr, OPEN_EXISTING,
                                   FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                                   nullptr));
      if (!handle)
        failed();
      if (!(information(handle.get()).dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
        throw Error("FORBIDDEN", "Expected directory");
      ancestors.push_back(std::move(handle));
    };
    hold(path == absolute);
    for (auto &part : absolute.relative_path()) {
      path /= part;
      hold(path == absolute);
    }
    for (size_t i = 0; i < count; ++i) {
      WinHandle handle(relative_file(ancestors.back().get(), wide(parts[i]),
                                     FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY,
                                     FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING, true));
      if (!handle)
        failed();
      information(handle.get());
      path /= wide(parts[i]);
      ancestors.push_back(std::move(handle));
    }
  }
};
WinHandle open_file(const Directory &parent, const std::wstring &name, DWORD access,
                    DWORD creation = OPEN_EXISTING, DWORD share = FILE_SHARE_READ) {
  WinHandle file(relative_file(parent.ancestors.back().get(), name, access, share, creation));
  if (!file)
    failed();
  if (information(file.get()).dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
    throw Error("FORBIDDEN", "Expected a regular file");
  if (GetFileType(file.get()) != FILE_TYPE_DISK)
    throw Error("FORBIDDEN", "Expected a disk file");
  return file;
}
int64_t read_at(HANDLE file, char *buffer, size_t length, int64_t offset) {
  LARGE_INTEGER position;
  position.QuadPart = offset;
  DWORD count = 0;
  if (!SetFilePointerEx(file, position, nullptr, FILE_BEGIN) ||
      !ReadFile(file, buffer, DWORD(length), &count, nullptr))
    failed();
  return count;
}
void write_at(HANDLE file, const std::string &bytes, int64_t offset) {
  LARGE_INTEGER position;
  position.QuadPart = offset;
  DWORD count = 0;
  if (!SetFilePointerEx(file, position, nullptr, FILE_BEGIN) ||
      !WriteFile(file, bytes.data(), DWORD(bytes.size()), &count, nullptr) || count != bytes.size())
    failed();
}
std::string encode(const std::string &bytes) {
  if (bytes.empty())
    return "";
  std::string output(4 * ((bytes.size() + 2) / 3), '\0');
  EVP_EncodeBlock(reinterpret_cast<unsigned char *>(output.data()),
                  reinterpret_cast<const unsigned char *>(bytes.data()), int(bytes.size()));
  return output;
}
std::string decode(const std::string &text) {
  if (text.empty())
    return "";
  if (text.size() > 4 * ((chunk_limit + 2) / 3) || text.size() % 4)
    throw Error("INVALID_REQUEST", "Invalid file chunk");
  std::string bytes(text.size() / 4 * 3, '\0');
  int count =
      EVP_DecodeBlock(reinterpret_cast<unsigned char *>(bytes.data()),
                      reinterpret_cast<const unsigned char *>(text.data()), int(text.size()));
  if (count < 0)
    throw Error("INVALID_REQUEST", "Invalid base64");
  if (text.back() == '=')
    --count;
  if (text.size() > 1 && text[text.size() - 2] == '=')
    --count;
  if (count < 0 || count > chunk_limit)
    throw Error("INVALID_REQUEST", "Invalid file chunk");
  bytes.resize(count);
  if (encode(bytes) != text)
    throw Error("INVALID_REQUEST", "Noncanonical base64");
  return bytes;
}
} // namespace
struct WorkspaceFiles::Upload {
  std::unique_ptr<Directory> parent;
  WinHandle file, previous_file;
  std::wstring name;
  std::string root, owner, previous;
  std::string id, sha256;
  int64_t size = 0, offset = 0, touched = now();
  bool published = false;
  std::map<int64_t, std::string> pending;
  ~Upload() {
    if (file && !published) {
      FILE_DISPOSITION_INFO disposition{TRUE};
      SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition,
                                 sizeof(disposition));
    }
  }
};
WorkspaceFiles::WorkspaceFiles(Store &store) : store_(store) {}
WorkspaceFiles::~WorkspaceFiles() = default;
void WorkspaceFiles::clear() { uploads_.clear(); }
void WorkspaceFiles::cleanup() {
  for (auto it = uploads_.begin(); it != uploads_.end();) {
    if (now() - it->second->touched > 600000) {
      auto &upload = *it->second;
      FILE_DISPOSITION_INFO disposition{TRUE};
      const bool reclaimed = !upload.published && upload.file &&
                             SetFileInformationByHandle(upload.file.get(), FileDispositionInfo,
                                                        &disposition, sizeof(disposition));
      if (reclaimed)
        upload.file.reset();
      finish_receipt(upload.root, upload.owner, upload.id,
                     {{"state", "unknown"},
                      {"error",
                       {{"code", "RESULT_UNKNOWN"},
                        {"message", "Original upload expired; reconcile its target"}}}},
                     reclaimed);
      it = uploads_.erase(it);
    } else
      ++it;
  }
}
Json WorkspaceFiles::request(const std::string &root, const std::string &sandbox,
                             const std::string &owner, const Json &d) {
  validate_workspace_upload(d, store_.delivery_instance());
  cleanup();
  auto operation = d.at("operation").get<std::string>();
  if (operation == "list") {
    auto parts = components(d.value("path", ""));
    Directory directory(root, parts, parts.size());
    std::map<std::string, Json> page;
    auto after = d.value("after", "");
    std::vector<unsigned char> storage(64 * 1024);
    auto kind = FileIdBothDirectoryRestartInfo;
    while (GetFileInformationByHandleEx(directory.ancestors.back().get(), kind, storage.data(),
                                        DWORD(storage.size()))) {
      kind = FileIdBothDirectoryInfo;
      size_t position = 0;
      for (;;) {
        auto entry = reinterpret_cast<FILE_ID_BOTH_DIR_INFO *>(storage.data() + position);
        if (!(entry->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
          try {
            auto name =
                utf8(std::wstring(entry->FileName, entry->FileNameLength / sizeof(wchar_t)));
            components(name); // Also hide internal, device and unsupported names.
            if (name > after) {
              bool dir = (entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
              page[name] = {{"name", name},
                            {"directory", dir},
                            {"size", dir ? 0 : entry->EndOfFile.QuadPart}};
              if (page.size() > 101)
                page.erase(std::prev(page.end()));
            }
          } catch (const Error &) {
          }
        }
        if (!entry->NextEntryOffset)
          break;
        position += entry->NextEntryOffset;
      }
    }
    if (GetLastError() != ERROR_NO_MORE_FILES)
      failed();
    bool more = page.size() > 100;
    if (more)
      page.erase(std::prev(page.end()));
    Json data = Json::array();
    for (auto &[name, entry] : page)
      data.push_back(entry);
    return {{"entries", data},
            {"next", more ? Json(page.rbegin()->first) : Json()},
            {"writable", sandbox == "workspace-write"},
            {"maxSize", credit::upload_file}};
  }
  if (operation == "read") {
    auto parts = components(d.at("path"));
    if (parts.empty())
      throw Error("INVALID_PATH", "Select a file");
    Directory parent(root, parts, parts.size() - 1);
    auto file = open_file(parent, wide(parts.back()), GENERIC_READ);
    auto size = size_of(information(file.get()));
    if (size > credit::upload_file)
      throw Error("FILE_TOO_LARGE", "File exceeds transfer limit");
    auto offset = d.value("offset", int64_t(0));
    if (offset < 0 || uint64_t(offset) > size)
      throw Error("INVALID_REQUEST", "Invalid download offset");
    auto stamp = version(file.get());
    if (d.contains("version") && d["version"] != stamp)
      throw Error("FILE_CHANGED", "File changed; restart download");
    std::string bytes(std::min<int64_t>(chunk_limit, size - offset), '\0');
    if (!bytes.empty())
      bytes.resize(read_at(file.get(), bytes.data(), bytes.size(), offset));
    if (version(file.get()) != stamp || (bytes.empty() && uint64_t(offset) < size))
      throw Error("FILE_CHANGED", "File changed; restart download");
    return {{"data", encode(bytes)},
            {"size", size},
            {"offset", offset + bytes.size()},
            {"version", stamp}};
  }
  const auto id = d.at("uploadId").get<std::string>();
  const auto identity = workspace_upload_identity(root, owner, id);
  const auto receipt = upload_receipt(root, owner, id);
  if (operation == "status" || operation == "finish") {
    if (!receipt.is_null() && receipt.at("phase") != "started") {
      if (operation == "finish" && receipt.at("phase") == "completed" &&
          d.at("sha256") != receipt.at("result").at("sha256"))
        throw Error("UPLOAD_CONFLICT",
                    "Completed file checksum differs from the original intention");
      if (operation == "status" || receipt.at("phase") == "completed")
        return receipt.at("result");
      throw Error("RESULT_UNKNOWN", "Original upload was retired; reconcile its target");
    }
    if (operation == "status") {
      auto it = uploads_.find(identity);
      if (it == uploads_.end())
        return {{"state", receipt.is_null() ? "not_found" : "unknown"}};
      return {{"state", it->second->published ? "unknown" : "uploading"},
              {"offset", it->second->offset}};
    }
  }
  if (sandbox != "workspace-write")
    throw Error("FORBIDDEN", "Uploads are disabled by the Agent read-only policy");
  if (operation == "cancel" && !receipt.is_null() && receipt.at("phase") != "started")
    return receipt.at("result");
  if (!valid_id(id))
    throw Error("INVALID_REQUEST", "Invalid upload identifier");
  if (operation == "begin") {
    if (!receipt.is_null()) {
      begin_receipt(root, owner, id, d);
      const auto existing = uploads_.find(identity);
      if (existing == uploads_.end())
        throw Error("RESULT_UNKNOWN", "Original upload no longer has a live staging file");
      return {{"offset", existing->second->offset}, {"window", 4}};
    }
    if (uploads_.size() >= 4)
      throw Error("CAPACITY", "At most four concurrent file uploads");
    auto parts = components(d.at("path"));
    auto size = d.value("size", int64_t(-1));
    if (parts.empty() || size < 0 || size > credit::upload_file)
      throw Error("INVALID_REQUEST", "Invalid file size or path");
    auto upload = std::make_unique<Upload>();
    upload->parent = std::make_unique<Directory>(root, parts, parts.size() - 1);
    upload->name = wide(parts.back());
    upload->root = root;
    upload->owner = owner;
    upload->id = id;
    upload->size = size;
    upload->sha256 = d.at("sha256");
    try {
      auto previous = open_file(*upload->parent, upload->name, GENERIC_READ, OPEN_EXISTING,
                                FILE_SHARE_READ | FILE_SHARE_DELETE);
      if (!d.value("overwrite", false))
        throw Error("FILE_EXISTS", "Explicitly allow overwrite");
      upload->previous = version(previous.get());
      upload->previous_file = std::move(previous);
    } catch (const Error &error) {
      if (error.code != "FILE_NOT_FOUND")
        throw;
    }
    begin_receipt(root, owner, id, d);
    upload->file = WinHandle(
        relative_file(upload->parent->ancestors.back().get(), wide(".coc-upload-" + uuid()),
                      GENERIC_READ | GENERIC_WRITE | DELETE, FILE_SHARE_READ | FILE_SHARE_DELETE,
                      CREATE_NEW, false, true));
    if (!upload->file)
      failed();
    uploads_[identity] = std::move(upload);
    return {{"offset", 0}, {"window", 4}};
  }
  auto it = uploads_.find(identity);
  if (it == uploads_.end() || it->second->root != root || it->second->owner != owner)
    throw Error("UPLOAD_NOT_FOUND", "Upload is missing, expired or belongs to another credential");
  auto &upload = *it->second;
  if (operation == "finish" && d.at("sha256") != upload.sha256)
    throw Error("UPLOAD_CONFLICT", "Finish checksum differs from the original upload intention");
  upload.touched = now();
  if (operation == "cancel") {
    if (!upload.published) {
      FILE_DISPOSITION_INFO disposition{TRUE};
      if (!SetFileInformationByHandle(upload.file.get(), FileDispositionInfo, &disposition,
                                      sizeof(disposition)))
        throw Error("RESULT_UNKNOWN", "Cannot reclaim original upload staging file");
      upload.file.reset();
    }
    Json result = {{"ok", !upload.published},
                   {"state", upload.published ? "unknown" : "cancelled"}};
    finish_receipt(root, owner, id, result, true);
    uploads_.erase(it);
    return result;
  }
  if (operation == "chunk") {
    auto bytes = decode(d.at("data"));
    auto offset = d.value("offset", int64_t(-1));
    if (offset < 0 || offset + int64_t(bytes.size()) > upload.size)
      throw Error("INVALID_REQUEST", "Invalid upload chunk offset");
    if (offset < upload.offset && offset + int64_t(bytes.size()) <= upload.offset) {
      std::string prior(bytes.size(), '\0');
      if (read_at(upload.file.get(), prior.data(), prior.size(), offset) != int64_t(prior.size()) ||
          prior != bytes)
        throw Error("UPLOAD_CONFLICT", "Upload retry does not match stored bytes");
      if (!FlushFileBuffers(upload.file.get()))
        failed();
      return {{"offset", upload.offset}};
    }
    if (offset < upload.offset || (bytes.empty() && upload.size > 0))
      throw Error("UPLOAD_CONFLICT", "Upload overlaps committed bytes");
    if (offset > upload.offset + 4 * chunk_limit)
      throw Error("BACKPRESSURE", "Upload exceeds the four-chunk reorder window");
    const auto duplicate = upload.pending.find(offset);
    if (duplicate != upload.pending.end()) {
      if (duplicate->second != bytes)
        throw Error("UPLOAD_CONFLICT", "Upload retry does not match pending bytes");
      return {{"offset", upload.offset}};
    }
    for (const auto &[start, value] : upload.pending)
      if (offset < start + int64_t(value.size()) && start < offset + int64_t(bytes.size()))
        throw Error("UPLOAD_CONFLICT", "Upload chunks overlap");
    if (upload.pending.size() >= 4)
      throw Error("BACKPRESSURE", "Upload reorder buffer full");
    upload.pending.emplace(offset, std::move(bytes));
    while (!upload.pending.empty() && upload.pending.begin()->first == upload.offset) {
      const auto &next = upload.pending.begin()->second;
      write_at(upload.file.get(), next, upload.offset);
      upload.offset += next.size();
      upload.pending.erase(upload.pending.begin());
    }
    if (!FlushFileBuffers(upload.file.get()))
      failed();
    return {{"offset", upload.offset}};
  }
  if (operation != "finish")
    throw Error("INVALID_REQUEST", "Unknown file operation");
  if (upload.offset != upload.size)
    throw Error("UPLOAD_INCOMPLETE", "All file bytes must arrive before publishing");
  if (!FlushFileBuffers(upload.file.get()))
    failed();
  EVP_MD_CTX *raw = EVP_MD_CTX_new();
  if (!raw)
    throw Error("RESULT_UNKNOWN", "Cannot calculate upload checksum");
  std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> hash(raw, EVP_MD_CTX_free);
  if (EVP_DigestInit_ex(raw, EVP_sha256(), nullptr) != 1)
    throw Error("RESULT_UNKNOWN", "Cannot initialize upload checksum");
  char buffer[65536];
  for (int64_t offset = 0; offset < upload.size;) {
    auto count = read_at(upload.file.get(), buffer, sizeof(buffer), offset);
    if (count <= 0)
      throw Error("RESULT_UNKNOWN", "Cannot verify published file");
    if (EVP_DigestUpdate(raw, buffer, count) != 1)
      throw Error("RESULT_UNKNOWN", "Cannot calculate upload checksum");
    offset += count;
  }
  unsigned char digest[EVP_MAX_MD_SIZE];
  unsigned length = 0;
  if (EVP_DigestFinal_ex(raw, digest, &length) != 1)
    throw Error("RESULT_UNKNOWN", "Cannot complete upload checksum");
  std::ostringstream checksum;
  for (unsigned i = 0; i < length; ++i)
    checksum << std::hex << std::setw(2) << std::setfill('0') << static_cast<unsigned>(digest[i]);
  if (checksum.str() != upload.sha256)
    throw Error("UPLOAD_CONFLICT", "Staging file checksum differs from the original intention");
  if (!upload.published) {
    if (!upload.previous.empty()) {
      auto current = open_file(*upload.parent, upload.name, GENERIC_READ, OPEN_EXISTING,
                               FILE_SHARE_READ | FILE_SHARE_DELETE);
      if (version(current.get()) != upload.previous)
        throw Error("FILE_CHANGED", "Upload target changed; review before overwriting");
      PSECURITY_DESCRIPTOR descriptor = nullptr;
      PACL acl = nullptr;
      if (GetSecurityInfo(current.get(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr,
                          nullptr, &acl, nullptr, &descriptor) != ERROR_SUCCESS)
        throw Error("FILE_IO", "Cannot preserve upload target permissions");
      SECURITY_DESCRIPTOR_CONTROL control = 0;
      DWORD revision = 0;
      bool inspected = GetSecurityDescriptorControl(descriptor, &control, &revision) != FALSE;
      auto result = inspected ? SetSecurityInfo(upload.file.get(), SE_FILE_OBJECT,
                                                DACL_SECURITY_INFORMATION |
                                                    ((control & SE_DACL_PROTECTED)
                                                         ? PROTECTED_DACL_SECURITY_INFORMATION
                                                         : UNPROTECTED_DACL_SECURITY_INFORMATION),
                                                nullptr, nullptr, acl, nullptr)
                              : ERROR_INVALID_SECURITY_DESCR;
      LocalFree(descriptor);
      if (result != ERROR_SUCCESS)
        throw Error("FILE_IO", "Cannot preserve upload target permissions");
    }
    // Classic NT replacement requires closing our handle to the old target.
    // Its version and ACL were checked above, immediately before publication.
    upload.previous_file.reset();
    // Rename the open staging handle; no shell, path traversal or partial target.
    const auto &target = upload.name;
    std::vector<unsigned char> storage(sizeof(FILE_RENAME_INFO) + target.size() * sizeof(wchar_t));
    auto rename = reinterpret_cast<FILE_RENAME_INFO *>(storage.data());
    rename->ReplaceIfExists = !upload.previous.empty();
    rename->RootDirectory = upload.parent->ancestors.back().get();
    rename->FileNameLength = DWORD(target.size() * sizeof(wchar_t));
    std::copy(target.begin(), target.end(), rename->FileName);
    rename_relative(upload.file.get(), rename, DWORD(storage.size()));
    upload.published = true;
  }
  Json result = {{"ok", true},
                 {"state", "completed"},
                 {"size", upload.size},
                 {"sha256", checksum.str()},
                 {"completedAt", now()}};
  finish_receipt(root, owner, id, result, true);
  uploads_.erase(it);
  return result;
}
} // namespace coc
