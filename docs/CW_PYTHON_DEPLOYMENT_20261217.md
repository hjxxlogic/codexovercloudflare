# CW Python 任务 0.6.38 部署记录

2026-12-17（北京时间），源提交 [8b27981](https://github.com/hjxxlogic/codexovercloudflare/commit/8b27981e025675711fcc7235612ff93964081710)。按用户要求跳过 GitHub Actions，无对应 CI 运行。使用干净工作树本地构建，产物未经过 CI 验证。开发期间通过 16 项 CTest、502 项 Vitest、21 项部署脚本测试及 CW 端到端测试。模拟 Codex 验证了 86400 秒参数和异步结果回读，未运行满 24 小时。

| 对象 | SHA-256 |
| --- | --- |
| 构建源摘要 | `5e9449d0b0599312397e1b123ded20f89dc846fc92174c629bcd9b6e35983167` |
| 生产 Worker index.js | `76c2a721418333b31a596d146500d79ec6126fb23cbc6201765c5927e682e66c` |
| ubuntu 运行中的 coc-agent | `2dff52187a7fb63cad8fe9c2cf34c2520e67b393d1b544bc58571e9be376c0ae` |

## 生产 CW

使用 `scripts/deploy-cloud.py --target production --local-build --apply` 更新 [CW](https://r.xlogic.cc/)。Wrangler 上传成功后，在配置自定义域名时因已有外部管理的 DNS 记录报告 100117，脚本以失败退出。保留原 DNS，另行回读 Cloudflare 上的 Worker 模块并核对摘要。原域名健康检查返回 0.6.38，85 个线上文件与暂存文件逐字节相同，包括网页资源、用户手册、清单和全部既有归档。公开下载包保留 0.6.37，未广播升级。

## 本机 Agent

仅更新 ubuntu 用户的 coc-agent.service。部署前有 1 个活动会话，获授权后通过 `scripts/deploy-agent.py --local-build --local --allow-restart-active --apply` 备份并从 0.6.37 更新。重启可能中断该会话。未更新其他用户或远端主机。

安装后连续验证 120 秒，服务保持运行、进程未重启、Relay 握手成功。已核对运行中二进制的提交、摘要和备份文件。机器证据保存在忽略目录 `.local/cw-0638/.local/` 下的 deploy-cloud 和 deploy-agent 目录中，云端独立回读结果见 verified-live.json。
