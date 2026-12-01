# VS Code Web 0.6.32 生产部署（2026-12-01）

- 源码提交为 `6aa3cfd0c40f14a7a82a99410c4c4191489cbdd5`，源码摘要为 `8496b696cc7fe38eb29bc7ba8e22d6f40e542e1d087b1b50d00a5589fdd7f886`。必需的 regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64 作业全部通过。[GitHub Actions](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/46606809626)
- 生产 CW `r.xlogic.cc` 部署了同一次 CI 的网页和 Worker。Cloudflare 版本为 `cc361ca0-eb2a-4d68-9b53-37970ce3ceea`，Worker 入口 SHA-256 为 `df051988ff1b6a64a85badebf45281f5d45082ab6cef2b23ed297691dd8d7080`。部署脚本逐字节核对线上公开资源，健康接口返回 0.6.32。下载页保留原有 0.6.26 原生发行包。
- racknerd 上的 `hj` 用户级 Agent 从 0.6.27 升级到 0.6.32。安装前确认空闲并保留二进制备份。安装脚本通过 120 秒运行和 Relay 连接检查。线上 Relay 返回 `vscodeWeb=true` 和 `ideRelay=true`。生产验证覆盖服务连接及能力查询，交互式邮箱登录后的安装和升级由本地回归覆盖。

| CI 制品         | SHA-256                                                            |
| --------------- | ------------------------------------------------------------------ |
| verified-web    | `0d4a9d90fdcdda45c53275226c73fe4387ae9df4b0593ab62e99ec0ac9ac2302` |
| verified-worker | `9cfa30792cb672533ef6697979cdcc49f7b0aef8e5064ee32af41f73b9061d00` |
| linux-musl      | `ed0b0aea3bec676fcc7c66ea3bba73115a77b08131d8992097f973dc2635b4b3` |

Agent 制品内二进制 SHA-256 为 `924d4fb093e7200477ee390abc1711ba2be37dde69b5c6f889cbdd07d2f75ade`。机器本地证据保存在忽略的 `.local/release-0.6.32/.local/deploy-cloud/46606809626/` 和 `.local/deploy-agent/46606809626/`。
