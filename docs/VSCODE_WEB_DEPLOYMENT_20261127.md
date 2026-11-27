# VS Code Web 部署记录

2026-11-27，按用户要求从本地提交 `e3c9f701cfa41dc563900b16f0ff2f25bbbf6ee5` 构建并部署，跳过 GitHub Actions。目标为 ubuntu 的活动 Agent 及其配置中登记的 Relay `https://r.xlogic.cc`。

| 组件 | 部署结果 |
| --- | --- |
| Worker / CW | Cloudflare 版本 `174eaa64-a795-4323-ad99-e6a9aad1f1f3`，健康检查及线上静态文件逐字节校验通过 |
| Worker 模块 | `sha256:a62682876dce5e3e94084d7c505d4d8de2e5a6f2eebde0d5c133eac8bda4ef34` |
| ubuntu Agent | Linux 本地构建 SHA-256 `1edc6b27e78506e881b0a0da4d017678f5583a3971585a42a960d94552426459`，脚本确认空闲、备份并替换，随后确认服务重新连接 |
| 本机编辑器 | 已安装用户级 unit 和匹配的 Remote-SSH Web 缓存。启动已安装的 unit 后，私有 socket 返回 HTTP 200 和真实工作台 HTML，验证实例已结束 |
| 线上未登录请求 | 仅用共享 Access 入场凭据访问启动接口，返回 HTTP 401 `UNAUTHORIZED` |
| 公网 IDE | 首次部署时目标区 DNS 和 WAF API 返回 HTTP 403。后续进展见下表 |

同日从提交 `30e447ae659a1b9c6cc2ce43324d0282f95b8068` 本地构建并更新 Worker，按要求跳过 GitHub Actions。此版本按当前用户的 CW 主机授权签发 IDE 票据。

| 组件 | 部署结果 |
| --- | --- |
| Worker / CW | 已发布至 `r.xlogic.cc`，版本 `15d1fc47-ac03-4ee3-9633-8b680423b714`，Worker 模块 SHA-256 为 `c4db227c5f87244ae106f4e092547bc5dc76ac1fb7fcacdaaaac7df8a90cae64`。线上健康检查通过，公开静态文件与构建产物逐字节一致 |
| ubuntu Tunnel | 已创建命名 Tunnel，ubuntu 用户服务已启动，cloudflared 日志确认已注册四条连接 |
| 源站保护 | 已验证目标区 DNS 权限，已创建并回读源站 WAF 规则。使用 Wrangler 登录凭据及提供的 API Token 创建专用 Access 服务令牌均返回 HTTP 403 |
| 线上验收 | 源站 DNS 和 Worker 的 IDE 绑定待启用。从 CW 登录后打开工作台及跨账号拒绝访问仍待线上验证 |

部署脚本的原始证据在本机忽略目录 `.local/deploy-agent/` 和 `.local/deploy-cloud/`。配置步骤见 [VS Code Web](VSCODE_WEB.md)。
