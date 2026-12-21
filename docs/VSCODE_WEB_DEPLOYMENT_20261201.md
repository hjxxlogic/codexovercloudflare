# VS Code Web 0.6.32 生产部署（2026-12-01）

- 源码提交为 `6aa3cfd0c40f14a7a82a99410c4c4191489cbdd5`，源码摘要为 `8496b696cc7fe38eb29bc7ba8e22d6f40e542e1d087b1b50d00a5589fdd7f886`。必需的 regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64 作业全部通过。[GitHub Actions](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/46606809626)
- 生产 CW `r.xlogic.cc` 部署了同一次 CI 的网页和 Worker。Cloudflare 版本为 `cc361ca0-eb2a-4d68-9b53-37970ce3ceea`，Worker 入口 SHA-256 为 `df051988ff1b6a64a85badebf45281f5d45082ab6cef2b23ed297691dd8d7080`。部署脚本逐字节核对线上公开资源，健康接口返回 0.6.32。该次部署保留了原有 0.6.26 原生发行包，随后单独发布 0.6.32 下载包。
- racknerd 上的 `hj` 用户级 Agent 从 0.6.27 升级到 0.6.32。安装前确认空闲并保留二进制备份。安装脚本通过 120 秒运行和 Relay 连接检查。线上 Relay 返回 `vscodeWeb=true` 和 `ideRelay=true`。生产验证覆盖服务连接及能力查询，交互式邮箱登录后的安装和升级由本地回归覆盖。

| CI 制品         | SHA-256                                                            |
| --------------- | ------------------------------------------------------------------ |
| verified-web    | `0d4a9d90fdcdda45c53275226c73fe4387ae9df4b0593ab62e99ec0ac9ac2302` |
| verified-worker | `9cfa30792cb672533ef6697979cdcc49f7b0aef8e5064ee32af41f73b9061d00` |
| linux-musl      | `ed0b0aea3bec676fcc7c66ea3bba73115a77b08131d8992097f973dc2635b4b3` |

Agent 制品内二进制 SHA-256 为 `924d4fb093e7200477ee390abc1711ba2be37dde69b5c6f889cbdd07d2f75ade`。机器本地证据保存在忽略的 `.local/release-0.6.32/.local/deploy-cloud/46606809626/` 和 `.local/deploy-agent/46606809626/`。

## 0.6.32 公开下载包

从同一提交和 CI 发布 Linux Ubuntu 20.04、Debian 12、musl、Windows x64 的 CoC Agent / CLI 下载包及源码包。生产 Cloudflare 版本为 `6faeac98-ccf5-4e1f-97de-41c0755e37b1`，健康检查、公开资源及五个包的线上下载 SHA-256 均通过。发布范围为生产下载页，主机自动更新通知另行管理。

| 线上文件                                     | SHA-256                                                            |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `coc-0.6.32-linux-x86_64-debian12.tar.gz`    | `5f105af033ba5288ba55b002e36f594994256685823f014150664115c22f4b7b` |
| `coc-0.6.32-linux-x86_64-musl.tar.gz`        | `699a59e99391e9a4396cb6d804ffb838a8971c980a02bcbbb4033aa69c337179` |
| `coc-0.6.32-linux-x86_64-ubuntu20.04.tar.gz` | `75890d6a276eacba7ddc07ebfdc3f6078edfab39a14049c07edf3746d1e76494` |
| `coc-0.6.32-windows-x64.zip`                 | `0bc9ff6bb48bf2dd662d93a41d77fbf530e4a7800fc257edf4f471e4e0cffd6d` |
| `codex-over-cloudflare-0.6.32-source.tar.gz` | `68abf2d7e867c13466520aa6fe1ddc4dee5b1149cd04a4543f16f8287f2d8c4c` |

## 本机切换至 0.6.32 musl 静态包

- 本机 Ubuntu 24.04 上的 `ubuntu` 和 `x0`–`x9` 共 11 个用户级 `coc-agent.service` 从动态版 0.6.27 切换到 musl 静态版 0.6.32。`x0`–`x9` 已安装的 10 个 `coc-client` 同步换为同一发行包中的静态版。
- 线上 musl 包与提交 `6aa3cfd0c40f14a7a82a99410c4c4191489cbdd5` 的 CI 制品内包 SHA-256 一致。已安装 Agent 的 SHA-256 为 `924d4fb093e7200477ee390abc1711ba2be37dde69b5c6f889cbdd07d2f75ade`，CLI 为 `4891e778ea7b076e5637eea122f059603b38d154946e1e2336c324b06d13e4ad`。[GitHub Actions](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/46606809626)
- 每个 Agent 在确认空闲后备份并重启，均通过 120 秒服务检查并重连 `r.xlogic.cc`。最终在 22:15 CST 逐一核对运行中的 Agent 与磁盘上的 CLI 的版本、提交、SHA-256 和 ELF 静态链接属性。旧二进制备份在各自安装目录，机器本地证据见 `.local/musl-0.6.32-20261201/verification.json`。此次验证覆盖服务连接和二进制身份，未提交模型任务。
