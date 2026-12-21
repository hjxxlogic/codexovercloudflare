# CW 0.6.36 项目授权修复与下载包部署

2026-12-14，提交 `e7de735e8697fde805ffb46130d44da824969500` 的 [Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/49228755775) 六个必需任务均通过，包括 regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64。GitHub Release 任务跳过。

使用 `scripts/deploy-cloud.py --target production --run-id 49228755775 --publish-downloads --apply` 部署生产 Worker、网页与[下载包](https://r.xlogic.cc/downloads/)。未发送更新通知，未主动重启用户服务。Wrangler 上传后因现有外部 DNS 记录返回 100117，保留原记录。通过 Cloudflare API 独立确认版本 `5f535210-264c-433e-ae14-388da5746859` 承接 100% 流量。生产健康检查返回 0.6.36，未登录访问 MCP 返回 401。Worker 模块和 96 个线上文件均与部署目录匹配，下载清单包含四个平台和源码，逐包核对了[校验清单](https://r.xlogic.cc/downloads/SHA256SUMS)。

本地 501 项测试和浏览器端到端测试通过。复现旧标签页提交细分权限的保存错误，修复后提示刷新。旧授权须手动确认项目。用同一测试 OAuth 连接验证授权后可列项目、列会话、读取历史和文件。未用用户的 ChatGPT 令牌核验实际项目，也未确认客户端报告的 INVALID_ARGUMENT 由哪一层产生。

## SHA-256

| 制品或文件 | 摘要 |
| --- | --- |
| verified-web | `77e233004fdd929e2f35aab0bceebd524a49152c34215a70acade1f4ca1c54ac` |
| verified-worker | `3927399af5d769114363fda645bfe8112e1ef20212e222c2178f2f294be49929` |
| linux-ubuntu20.04 | `09abfa04bc752342ebf270aa30ab3b184aaf7e9bc453c47d68e09e09dd5f308d` |
| linux-debian12 | `6e471f5fa2c6dc8d4bcffc99bb2a8d78758e12fe006c60b0f20f65f7ddc0604e` |
| linux-musl | `4bb865f82bbfdd7a6ad899f994fa670a8f95c4a6fd0ca379086ca96b639d5db1` |
| windows-x64 | `11475e92a1f004c9ff88e93ef4bb6f78008a6fb92c79e277b8500d3a9f780364` |
| index.js | `69d05883dd6829bf9b48d8f710be869a9d6558e1e9b1d82a82257c2e936ac424` |
| coc-0.6.36-linux-x86_64-debian12.tar.gz | `73670f378a79fac339be200cb4dcaee50b1d1bd12daa90b31a0cdf27269a77d1` |
| coc-0.6.36-linux-x86_64-musl.tar.gz | `590c2e8f13f108080b3564d346bedb51e317015f1cbe428cc8c8091d480c525f` |
| coc-0.6.36-linux-x86_64-ubuntu20.04.tar.gz | `9d275796be390f8450524d3f3e1f4ccbbe03c2421035606e712a5ca21e3c60cc` |
| coc-0.6.36-windows-x64.zip | `19a3976452fa093d91282fef13d71ef31ca7c5b870aa655df9a65a8bade0ee76` |
| codex-over-cloudflare-0.6.36-source.tar.gz | `b5911d853fcad01a5d4b4703d293c50584db4b6910c20e9772cba862e642968a` |

机器证据保存在 `.local/cw-0636-release/.local/deploy-cloud/49228755775/` 下的 `deployment.json`、`wrangler.log` 和 `verified-live.json`。
