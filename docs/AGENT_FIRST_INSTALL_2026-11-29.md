# Agent 首次安装（2026-11-29）

- 目标为 `racknerd-b30b3eb` 上的 `hj` 用户，首次安装 Linux x86_64 musl 版 `coc-agent` 0.6.26，安装路径为 `~/.local/opt/coc/coc-agent`。systemd 用户服务已启动并启用，账户已开启 linger。
- 制品来自提交 `502df2f4c73650fff5baf62c7702ba40c83a1743`。Regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64 六项作业全部通过。[GitHub Actions](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/44655102122)
- GitHub musl 制品 ZIP 的 SHA256 为 `b03ac93b0411fce58606f6dc313d14030d6bb0a28d085844ce3428dc0463d8d5`。远端运行进程的 SHA256 为 `59e90f1167943a2b06caaa0d12d7ef6c63e1930de9119d701bfc39a3f5b6e4fc`，与制品内二进制一致。
- Relay 配对、连接和项目列表已验证。临时项目 `tmpwork` 指向 `/home/hj/work/tmpwork`，状态为可用。运行账户下的 Codex 0.172.0 版本探测通过，本次验收未发起模型请求。
- `coc-agent doctor` 的数据库检查只接受 SQLite schema 0 和 1，因此对运行时正常创建的 schema 2 返回 `UNSUPPORTED_STORAGE_VERSION`。以只读方式对实际数据库运行 `PRAGMA integrity_check`，结果为 `ok`。
- 首次安装脚本的 20 项部署测试通过，主机核验和制品元数据保存在忽略的 `.local/hj-agent-install/`。

## VS Code Web

- Agent 空闲后已升级到 Linux musl 版 0.6.27，来源提交为 `bfebb08473a4e47e76a562188fa5f65a7e0e6b2d`。六项必需作业全部通过。[GitHub Actions](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/46251359789)
- 制品 ZIP 的 SHA256 为 `b0555a2cd93692771bec4f91847c4e9e2dc01ece6366403eef451565acc9ec52`。运行中的 Agent 二进制 SHA256 为 `167e980e2ea790435b6d8e7b6d5385a873009f4eacfaabe1c3d2d50c65b00cb3`，与 CI 制品一致。
- 已获用户许可，在 `hj` 账户启动微软 VS Code Web 1.148.0。私有 Unix socket 对 `tmpwork` 路径返回 HTTP 200 和真实工作台 HTML，systemd 用户服务模板通过校验。微软归档 SHA256 为 `8d31d590645c47e4a35ef228306e94907e41c1f7ba943788083a8dbee2165086`。
- 空闲安装服务成功退出。升级后 Agent 已重新连接，Relay 返回 `vscodeWeb=true`、`ideRelay=true`，`tmpwork` 仍显示为可用。上线验证覆盖了主机端工作台和 Relay 能力查询，个人浏览器登录后打开工作台尚未验证。核验材料位于忽略的 `.local/hj-ide-ci/`。
