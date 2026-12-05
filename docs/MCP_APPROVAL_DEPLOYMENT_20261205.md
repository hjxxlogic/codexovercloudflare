# CW MCP 工具审批 0.6.33 部署

2026-12-05 将源码提交 `5bcd997856b684ce720fd61f2ea28d95ee55d049` 推送至 GitHub master。按要求跳过 GitHub Actions，查询该提交的运行数为 0。Web、Worker 和本机 Agent 均从干净的提交本地构建，部署证据记录为 `ciVerified=false`。

- 生产 `r.xlogic.cc` 的 Cloudflare 版本为 `f6199da6-34d6-454a-b382-8ca7e7351384`。Worker 入口 SHA-256 为 `07c66893981676e1db7df5cbdb81bbe77fa094156b65c442e65bcd9ba118a3f4`。健康接口返回 0.6.33，部署脚本逐字节核对了线上 Web 资源及下载索引。原生公开下载包为 0.6.32。
- 本机 `ubuntu` 用户的 `coc-agent.service` 在无活跃任务时从 0.6.32 升级到本地动态链接的 0.6.33。新 Agent 的 SHA-256 为 `343a2741aa541e4d3eb6a14331d1ce58245be7727eff1ae98d1a733897891a05`。脚本保留了旧二进制的备份，完成 120 秒服务验证，并确认 Agent 连回 Relay。
- Agent 回归使用模拟 Codex 验证审批行为。生产复核覆盖 Worker 健康状态、静态资源和本机 Agent 连接，Simular Box 实机审批待验收。

机器证据保存在部署工作树的 `.local/deploy-cloud/` 和 `.local/deploy-agent/`。
