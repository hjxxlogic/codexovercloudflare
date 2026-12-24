# CW 与 Relay 的 MCP 协作者设置部署记录

2026-12-24 09:53（北京时间）将 [源码提交 `a342c9539c40002a01b715736c77631d66ec9513`](https://github.com/hjxxlogic/codexovercloudflare/commit/a342c9539c40002a01b715736c77631d66ec9513) 部署到生产环境 [r.xlogic.cc](https://r.xlogic.cc)。版本号沿用 0.6.39。GitHub 分支为 `ci/mcp-settings-20261224`。

[Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/51480409639) 的 regression、sanitizers、Ubuntu 20.04、Debian 12、linux-musl 和 windows-x64 均成功。分支构建跳过 publish-release。使用 `scripts/deploy-cloud.py --target production --commit a342c9539c40002a01b715736c77631d66ec9513 --run-id 51480409639 --gh-proxy --apply` 校验并部署，保留原生下载版本 `6bdaad5bf38b1bc59ee95c30fe434efce333e25a`。未升级 Agent 或发送更新通知。

## 线上核验

Wrangler 上传成功后，在绑定自定义域名时返回 100117，部署命令以非零状态退出。保留外部 DNS 配置。随后用 Wrangler deployments status 确认提交和运行编号一致，版本 `cc641f74-7b9f-41b1-904e-d2e81c2efbb6` 承接 100% 流量。使用部署脚本的 verify_existing_worker 和 verify_site 回读线上执行模块及 91 个公开文件，含下载包，均与暂存文件一致。`scripts/verify-cloud.ts` 的健康和未登录访问限制检查通过。原始部署记录和独立核验记录分别保存在忽略目录下的 deployment.json 和 deployment-verified.json。

最近调用从部署后开始记录。没有使用真实 Devin 连接验证，未更改线上协作者授权。

## SHA-256

| 对象 | 摘要 |
| --- | --- |
| 构建源 | `1ec46c43e082d67b4cdc8cd47a50bdbad3823f0b4ae49ff21363406c4c9d1a43` |
| verified-web.zip | `4f525938da8b9f0b4fcc756dafb6f808b79283c3d02767a352ec6220a08b8e7d` |
| verified-worker.zip | `79a7c0dce73385660ce374801a73ec23af78da7493eae57c52f7512366c13ae4` |
| Worker index.js | `f337650ca405e8fca9be60b4b563e0110191d84179baf1f8aebe92029d13531c` |
