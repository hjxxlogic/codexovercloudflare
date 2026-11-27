# VS Code Web 部署记录

2026-11-27，按用户要求从本地提交 `e3c9f701cfa41dc563900b16f0ff2f25bbbf6ee5` 构建并部署，跳过 GitHub Actions。目标为 ubuntu 的活动 Agent 及其配置中登记的 Relay `https://r.xlogic.cc`。

| 组件 | 部署结果 |
| --- | --- |
| Worker / CW | Cloudflare 版本 `174eaa64-a795-4323-ad99-e6a9aad1f1f3`，健康检查及线上静态文件逐字节校验通过 |
| Worker 模块 | `sha256:a62682876dce5e3e94084d7c505d4d8de2e5a6f2eebde0d5c133eac8bda4ef34` |
| ubuntu Agent | Linux 本地构建 SHA-256 `1edc6b27e78506e881b0a0da4d017678f5583a3971585a42a960d94552426459`，脚本确认空闲、备份并替换，随后确认服务重新连接 |
| 本机编辑器 | 已安装用户级 unit 和匹配的 Remote-SSH Web 缓存。启动已安装的 unit 后，私有 socket 返回 HTTP 200 和真实工作台 HTML，验证实例已结束 |
| 线上未登录请求 | 仅用共享 Access 入场凭据访问启动接口，返回 HTTP 401 `UNAUTHORIZED` |
| 公网 IDE | 目标区 DNS 和 WAF API 均返回 HTTP 403、Cloudflare 错误 10000。尚未启用 IDE 源站路由及 Worker IDE 绑定，个人账号与双账号线上验收待完成 |

部署脚本的原始证据在本机忽略目录 `.local/deploy-agent/` 和 `.local/deploy-cloud/`。配置步骤见 [VS Code Web](VSCODE_WEB.md)。
