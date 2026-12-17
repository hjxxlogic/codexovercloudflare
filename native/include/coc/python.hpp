#pragma once
#include "coc/common.hpp"

namespace coc {
inline int python_timeout_ms(const Json &data) {
  const auto it = data.find("timeoutSeconds");
  if (it == data.end())
    return 10000;
  if (!it->is_number_integer() || *it < 1 || *it > 86400)
    throw Error("INVALID_REQUEST", "timeoutSeconds must be an integer from 1 to 86400");
  return it->get<int>() * 1000;
}
} // namespace coc
