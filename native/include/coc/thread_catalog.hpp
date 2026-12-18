#pragma once
#include "process.hpp"

namespace coc {
using ThreadListRequest = std::function<void(Json, Completion)>;
bool project_conversation(const Json &thread, const std::string &root);
void list_conversations(ThreadListRequest request, const std::string &root, bool archived,
                        const Json &cursor, Completion done);
} // namespace coc
