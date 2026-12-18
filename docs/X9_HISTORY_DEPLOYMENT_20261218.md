# x9 项目历史目录部署

2026-12-18 北京时间 21 时，按用户明确要求跳过 GitHub Actions，无运行链接。使用干净工作树的本地 Release 构建，仅部署 x9 的 systemd 用户服务 coc-agent.service。未推送远端、更新其他账号、发布 Worker、网页或正式制品。

- 源提交 `1bd54b6ce1a634a911c3172b31c71bbaa12c95c4`，版本号沿用 0.6.39。
- 构建与运行进程的 SHA-256 均为 `315e109da27442a194198a647889a4eb0ecf841685be0cd997d7ad2e0ffbc535`。
- 部署脚本确认空闲并备份旧程序。新进程身份匹配，Relay 握手成功，连续 60 秒服务检查通过。部署证据保存在忽略目录 `.local/x9-history/.local/deploy-agent/`。
- 最终提交 CTest 16 项及原生加密端点线程测试通过。使用同一构建的目录代码只读查询 x9 Codex，DMR_AI_Write 返回根目录与 NewCodeAnalyze 各一条，tmpwork 返回两条主对话和两条旁支，另有两条归档对话。结果没有 Exec 和子代理。
- 未在用户浏览器中检查界面，未接管实际对话或调用模型。本地构建未经跨平台 CI 验证。
