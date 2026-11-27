#ifdef __linux__
#include "coc/ide.hpp"
#include <boost/beast.hpp>
#include <sodium.h>
#include <sys/stat.h>
#include <unistd.h>

namespace coc {
namespace {
namespace beast = boost::beast;
namespace http = beast::http;
namespace ws = beast::websocket;
using LocalSocket = asio::local::stream_protocol::socket;
constexpr size_t chunk_size = 64 * 1024;
using Send = std::function<void(Json)>;

std::string encode(const char *data, size_t n) {
  std::string out(sodium_base64_ENCODED_LEN(n, sodium_base64_VARIANT_ORIGINAL), '\0');
  sodium_bin2base64(out.data(), out.size(), reinterpret_cast<const unsigned char *>(data), n,
                    sodium_base64_VARIANT_ORIGINAL);
  out.pop_back();
  return out;
}
std::string decode(const std::string &s) {
  std::string out(chunk_size, '\0');
  size_t count = 0;
  if (sodium_base642bin(reinterpret_cast<unsigned char *>(out.data()), out.size(), s.data(),
                        s.size(), nullptr, &count, nullptr, sodium_base64_VARIANT_ORIGINAL))
    throw std::runtime_error("Invalid editor data");
  out.resize(count);
  return out;
}

class Exchange : public std::enable_shared_from_this<Exchange> {
  ws::stream<LocalSocket> stream_;
  const std::string path_;
  Send send_;
  std::function<void()> release_;
  http::request<http::empty_body> request_;
  http::request_serializer<http::empty_body> serializer_{request_};
  http::response_parser<http::buffer_body> parser_;
  ws::response_type upgrade_;
  beast::flat_buffer input_;
  std::array<char, chunk_size> block_;
  bool socket_, upload_, done_ = false, writing_ = false, reading_ = false, ready_ = false;
  size_t credit_ = 0;
  void completed(boost::system::error_code ec) {
    if (ec || done_)
      return finish(false);
    if (socket_) {
      if (upgrade_.result_int() != 101)
        return finish(false);
      send_({{"op", "upgrade"},
             {"protocol", std::string(upgrade_[http::field::sec_websocket_protocol])}});
      ready_ = true;
      read();
    } else {
      if (upload_)
        send_({{"op", "pull"}});
      auto self = shared_from_this();
      http::async_read_header(stream_.next_layer(), input_, parser_, [self](auto error, size_t) {
        if (error || self->done_)
          return self->finish(false);
        Json headers = Json::array();
        for (auto &h : self->parser_.get())
          headers.push_back({std::string(h.name_string()), std::string(h.value())});
        self->send_(
            {{"op", "head"}, {"status", self->parser_.get().result_int()}, {"headers", headers}});
        self->ready_ = true;
        if (self->parser_.is_done())
          return self->finish(true);
        self->read();
      });
    }
  }
  void read() {
    if (!ready_ || done_ || reading_ || !credit_)
      return;
    --credit_;
    reading_ = true;
    auto self = shared_from_this();
    if (socket_) {
      stream_.async_read_some(asio::buffer(block_), [self](auto ec, size_t n) {
        if (ec || self->done_)
          return self->finish(false);
        self->send_({{"op", "data"},
                     {"data", encode(self->block_.data(), n)},
                     {"text", self->stream_.got_text()},
                     {"fin", self->stream_.is_message_done()}});
        self->reading_ = false;
        self->read();
      });
    } else {
      auto &body = parser_.get().body();
      body.data = block_.data();
      body.size = block_.size();
      http::async_read_some(stream_.next_layer(), input_, parser_, [self](auto ec, size_t) {
        if (ec == http::error::need_buffer)
          ec.clear();
        if (ec || self->done_)
          return self->finish(false);
        auto n = self->block_.size() - self->parser_.get().body().size;
        if (n)
          self->send_({{"op", "data"}, {"data", encode(self->block_.data(), n)}});
        else
          ++self->credit_;
        self->reading_ = false;
        if (self->parser_.is_done())
          return self->finish(true);
        self->read();
      });
    }
  }

public:
  Exchange(asio::io_context &io, std::string path, const Json &open, Send send,
           std::function<void()> release)
      : stream_(io), path_(std::move(path)), send_(std::move(send)), release_(std::move(release)),
        socket_(open.value("ws", false)), upload_(open.value("body", false)) {
    const auto target = open.at("target").get<std::string>();
    if (target.empty() || target[0] != '/' || target.find_first_of(" \r\n") != std::string::npos)
      throw std::runtime_error("Invalid editor path");
    input_.reserve(chunk_size);
    request_.version(11);
    request_.method_string(open.at("method").get<std::string>());
    request_.target(target);
    for (const auto &h : open.at("headers"))
      request_.insert(h.at(0).get<std::string>(), h.at(1).get<std::string>());
    if (upload_)
      request_.chunked(true);
    parser_.body_limit((std::numeric_limits<std::uint64_t>::max)());
    parser_.skip(request_.method() == http::verb::head);
  }
  void start() {
    struct stat st {};
    auto parent = std::filesystem::path(path_).parent_path();
    if (lstat(parent.c_str(), &st) || !S_ISDIR(st.st_mode) || st.st_uid != geteuid() ||
        (st.st_mode & 0077) || lstat(path_.c_str(), &st) || !S_ISSOCK(st.st_mode) ||
        st.st_uid != geteuid())
      return finish(false);
    auto self = shared_from_this();
    stream_.next_layer().async_connect(
        asio::local::stream_protocol::endpoint(path_), [self](auto ec) {
          if (ec || self->done_)
            return self->finish(false);
          if (self->socket_) {
            self->stream_.read_message_max(max_queue);
            self->stream_.set_option(
                ws::stream_base::decorator([self_ptr = self.get()](ws::request_type &r) {
                  for (auto &h : self_ptr->request_)
                    r.set(h.name_string(), h.value());
                }));
            self->stream_.async_handshake(
                self->upgrade_, std::string(self->request_[http::field::host]),
                self->request_.target(), [self](auto e) { self->completed(e); });
          } else {
            http::async_write_header(self->stream_.next_layer(), self->serializer_,
                                     [self](auto e, size_t) { self->completed(e); });
          }
        });
  }
  void receive(const Json &f) {
    auto op = f.at("op");
    if (op == "cancel")
      return finish(false);
    if (op == "credit") {
      auto count = f.at("count").get<unsigned>();
      if (count > 8 || count + credit_ > 8)
        return finish(false);
      credit_ += count;
      return read();
    }
    if (op != "input" || writing_ || (!upload_ && !socket_))
      return finish(false);
    auto data = std::make_shared<std::string>(decode(f.at("data")));
    const bool fin = f.value("fin", true);
    writing_ = true;
    auto self = shared_from_this();
    auto written = [self, data](auto ec, size_t) {
      if (ec || self->done_)
        return self->finish(false);
      self->writing_ = false;
      if (self->upload_ || self->socket_)
        self->send_({{"op", "pull"}});
    };
    if (socket_) {
      if (!ready_)
        return finish(false);
      stream_.text(f.value("text", false));
      stream_.async_write_some(fin, asio::buffer(*data), written);
    } else {
      if (fin) {
        if (!data->empty())
          return finish(false);
        *data = "0\r\n\r\n";
        upload_ = false;
      } else {
        if (data->empty())
          return finish(false);
        std::ostringstream size;
        size << std::hex << data->size();
        *data = size.str() + "\r\n" + *data + "\r\n";
      }
      asio::async_write(stream_.next_layer(), asio::buffer(*data), written);
    }
  }
  void finish(bool ok) {
    if (done_)
      return;
    done_ = true;
    boost::system::error_code ignored;
    stream_.next_layer().close(ignored);
    send_({{"op", ok ? "end" : "close"}});
    release_();
  }
};

class Connection final : public IdeConnection, public std::enable_shared_from_this<Connection> {
  asio::io_context &io_;
  std::string path_;
  std::shared_ptr<Socket> wire_;
  std::map<std::string, std::shared_ptr<Exchange>> active_;
  void receive(const Json &f) {
    const auto id = f.at("id").get<std::string>();
    auto it = active_.find(id);
    if (f.at("op") != "open") {
      if (it != active_.end()) {
        auto stream = it->second;
        stream->receive(f);
      }
      return;
    }
    if (active_.size() >= 32 || it != active_.end()) {
      wire_->send({{"id", id}, {"op", "close"}});
      return;
    }
    auto weak = weak_from_this();
    auto stream = std::make_shared<Exchange>(
        io_, path_, f,
        [weak, id](Json msg) {
          if (auto self = weak.lock(); self && self->wire_) {
            msg["id"] = id;
            self->wire_->send(msg);
          }
        },
        [weak, id] {
          if (auto self = weak.lock())
            self->active_.erase(id);
        });
    active_[id] = stream;
    stream->start();
  }

public:
  Connection(asio::io_context &io, std::string path) : io_(io), path_(std::move(path)) {}
  void start(const Url &url, const std::string &host, const std::string &ticket) {
    auto weak = weak_from_this();
    wire_ = connect_socket(
        io_, url, ticket,
        [weak](Json f) {
          if (auto self = weak.lock())
            self->receive(f);
        },
        [weak](unsigned) {
          if (auto self = weak.lock())
            self->close();
        },
        "/ws/v1/ide/" + host);
    wire_->keepalive();
    wire_->start();
  }
  void close() override {
    auto wire = std::move(wire_);
    if (wire)
      wire->close();
    auto active = std::move(active_);
    for (auto &entry : active)
      entry.second->finish(false);
  }
};
} // namespace
std::shared_ptr<IdeConnection> connect_ide(asio::io_context &io, const Url &url,
                                           const std::string &host, const std::string &ticket,
                                           const std::string &socket) {
  auto connection = std::make_shared<Connection>(io, socket);
  connection->start(url, host, ticket);
  return connection;
}
} // namespace coc
#endif
