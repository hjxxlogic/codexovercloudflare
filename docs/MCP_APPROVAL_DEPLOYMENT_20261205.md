# CW MCP 工具审批 0.6.33 部署

2026-12-05 将源码提交 `5bcd997856b684ce720fd61f2ea28d95ee55d049` 推送至 GitHub master。按要求跳过 GitHub Actions，查询该提交的运行数为 0。Web、Worker 和本机 Agent 均从干净的提交本地构建，部署证据记录为 `ciVerified=false`。

- 生产 `r.xlogic.cc` 的 Cloudflare 版本为 `f6199da6-34d6-454a-b382-8ca7e7351384`。Worker 入口 SHA-256 为 `07c66893981676e1db7df5cbdb81bbe77fa094156b65c442e65bcd9ba118a3f4`。健康接口返回 0.6.33，部署脚本逐字节核对了线上 Web 资源及下载索引。原生公开下载包为 0.6.32。
- 本机 `ubuntu` 用户的 `coc-agent.service` 在无活跃任务时从 0.6.32 升级到本地动态链接的 0.6.33。新 Agent 的 SHA-256 为 `343a2741aa541e4d3eb6a14331d1ce58245be7727eff1ae98d1a733897891a05`。脚本保留了旧二进制的备份，完成 120 秒服务验证，并确认 Agent 连回 Relay。
- Agent 回归使用模拟 Codex 验证审批行为。生产复核覆盖 Worker 健康状态、静态资源和本机 Agent 连接，Simular Box 实机审批待验收。

机器证据保存在部署工作树的 `.local/deploy-cloud/` 和 `.local/deploy-agent/`。

## 公开下载包

生产下载页已更新至 0.6.33，Cloudflare 版本为 `bd37f441-2bee-431d-a92d-fd949f56beb9`。Linux x86_64 的 musl、Ubuntu 20.04 和 Debian 12 入口使用同一套静态 musl 程序，Windows x64 下载版本为 0.6.32。发布流程跳过 Actions，校验通过公网重新下载的全部归档，并核对 Worker 执行模块摘要。

musl 原生测试有 15 项通过，其中操作测试并行运行超时后单独重跑通过。容器内终端测试跳过。另有 8 项登录测试及 musl 更新测试通过。

```text
0bc9ff6bb48bf2dd662d93a41d77fbf530e4a7800fc257edf4f471e4e0cffd6d  coc-0.6.32-windows-x64.zip
8410fa5b2d5bc1539ee4bba3887f1d388e697974da60fae567c9c83b07bb6f21  coc-0.6.33-linux-x86_64-debian12.tar.gz
d36837deaacb1ddc13cdf62994ebec56769c55672554f1777a5e09ed9c36eae3  coc-0.6.33-linux-x86_64-musl.tar.gz
1818d43088ab6b66f6287ce677adceb0b618e992751e5379ddc0cede94900edb  coc-0.6.33-linux-x86_64-ubuntu20.04.tar.gz
7f950f022c832b3fe8bef7277872f4188e924eee42320c59cd7585f75ac0aac0  codex-over-cloudflare-0.6.33-source.tar.gz
```
