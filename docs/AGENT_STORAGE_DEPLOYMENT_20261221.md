# ubuntu Agent 正文回源升级

2026-12-21，目标为本机 ubuntu 的用户级 `coc-agent.service`。部署前版本为 0.6.39，提交 `b10f95b`。本次仍为 0.6.39，目标提交为 `6bdaad5bf38b1bc59ee95c30fe434efce333e25a`。不发布 Worker、CLI 或其他账户的程序，不修改现有配置。

[GitHub Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/50734524657) 的 regression、sanitizers、Ubuntu 20.04、Debian 12、linux-musl 和 windows-x64 全部通过。已核对 GitHub 制品摘要、清单及可执行文件身份。

| 对象 | SHA-256 |
| --- | --- |
| linux-musl.zip | `34149e30667eb203183ade2ed8077c38e2623f5f69519943b3245598aaa10059` |
| coc-agent | `e5f004fb9c7bd23bdf24e3e038adf0059e4e7c07d338e914afe99de70bae944e` |
| sourceDigest | `43773bd6bfcff198968ba03b5ae7971aadcccb7804129a227d2f2cc976fa3f72` |

本地 16 项原生测试通过，其中两项并发超时后串行通过。四组模拟 Codex 与原生 Agent 集成测试通过。隔离测试对比 560 条合计 140 MiB 的可恢复命令输出，两组均清理原始事件，逐条替换后逻辑占用由 153302698 字节降至 5345964 字节，逐条检查正文和引用。该测试未测量真实 Codex 的回源速度或不可回源数据的占比。

安装前检查发现当前会话正在使用目标服务，未授权强制重启。通过独立用户任务 `coc-storage-50734524657.service` 等待服务空闲，最长等待 24 小时。安装由 `scripts/deploy-agent.py` 执行，保留原二进制备份，要求 Relay 重连且 120 秒内进程稳定。实际结果以本机 `.local/deploy-agent/50734524657/deployment.json` 的 applied、installation 和服务日志为准。未完成验证前不得认定已部署。

已验证条目的读取依赖原 Codex 文件。无法确认来源的正文仍占本地预算，硬上限仍然生效。

## 安装验证结果

2026-12-21 14:23:05（北京时间）已确认空闲安装、旧版备份、Relay 重连及 120 秒服务稳定性检查成功。运行提交和二进制摘要均与上述目标一致。未发起线上模型任务。
