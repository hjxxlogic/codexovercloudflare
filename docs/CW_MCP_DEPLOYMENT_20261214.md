# CW 0.6.35 项目授权部署记录

2026-12-14，源码提交 `470b3283def19beae149d0956f1d47e778ff9cfd` 的 [Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/49220335573) 通过 regression、sanitizers、Ubuntu 20.04、Debian 12、musl、Windows x64。发布任务跳过，保留 0.6.34 下载包，未通知自动更新。

## 生产 Worker 和网页

使用 `scripts/deploy-cloud.py --target production --run-id 49220335573 --apply` 部署。Wrangler 上传成功后，域名绑定返回 100117 并以错误退出。保留外部管理的现有 DNS。通过 Cloudflare API 独立确认版本 `92029761-b4c4-457b-a1c1-9dec26f72181` 承接 100% 流量。生产域名健康接口返回 0.6.35，未认证的 MCP 请求返回 401。Worker 代码匹配 CI，91 个线上文件与部署目录逐字节一致。已授权交互在本地和 CI 验证。旧的细分授权需要重新确认项目。

## SHA-256

| 制品 | 摘要 |
| --- | --- |
| verified-web | `4f1b2b68cc38a8efb343c86695b49bf6cda03317afc12f0fc899f8db6059e357` |
| verified-worker | `01ef76b5b3f07daaa65f54f6a811cc9eeee4d1baf639bdf957d7e387cb722700` |
| Worker index.js | `eef3c64e191edb2882a3a187dce9307be6ad033aeb5f99516b0621bdbd979fe1` |
| linux-musl | `dba4968398f1d99d2e4a82b9dd7907dbba0d4ccef88f485f9a1d5f222c1f0ee7` |
| coc-agent | `2c583486d0da0427adea758f52ab5dd0e1df5b238534f64568e0e76c78a25ac4` |

## 本机 Agent

2026-12-14 14:22:43（北京时间），本机 `ubuntu` 用户的 `coc-agent.service` 已由 0.6.34 升至 0.6.35。原等待任务 `coc-deploy-0635-470b328.service` 在强制升级前检测到空闲，完成旧版备份、安装与重启，未再次强制重启。新进程通过 120 秒稳定性检查，已连接中继，运行中可执行文件的 SHA-256 与上表一致。其他用户的服务与更新设置保持原样。

安装结果见 `journalctl --user -u coc-deploy-0635-470b328.service`。机器证据位于 `.local/cw-0635-release/.local/` 下的 `deploy-agent/49220335573/deployment.json` 及 `deploy-cloud/49220335573/verified-live.json`。
