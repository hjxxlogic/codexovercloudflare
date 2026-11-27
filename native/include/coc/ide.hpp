#pragma once
#include "network.hpp"

namespace coc {
// The data channel and all editor sockets share one executor.
class IdeConnection {
public:
  virtual ~IdeConnection() = default;
  virtual void close() = 0;
};
std::shared_ptr<IdeConnection> connect_ide(asio::io_context &, const Url &, const std::string &host,
                                           const std::string &ticket, const std::string &socket);
} // namespace coc
