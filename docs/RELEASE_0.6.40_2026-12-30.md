# 0.6.40 MCP 文件传输部署记录

2026-12-30 15:27（北京时间）将 [源码提交 `6c93d9c17fd1491ecc7dbe228245c9a32dc1c680`](https://github.com/hjxxlogic/codexovercloudflare/commit/6c93d9c17fd1491ecc7dbe228245c9a32dc1c680) 部署到 [生产站点](https://r.xlogic.cc)。GitHub 分支为 `ci/mcp-transfer-20261230`。功能提交为 `dd8fdb1c10a35e6dd62e738f51b267d968b0c8dd`。

[Actions checks #52697682622](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/52697682622) 的 regression、sanitizers、Ubuntu 20.04、Debian 12、linux-musl 和 windows-x64 全部成功。分支构建跳过 publish-release。未打 GitHub 发布标签，未发送更新通知。

## 生产核验

使用 `scripts/deploy-cloud.py --target production --commit 6c93d9c17fd1491ecc7dbe228245c9a32dc1c680 --run-id 52697682622 --gh-proxy --publish-downloads --apply` 发布 Worker、网页、手册和[四平台下载区](https://r.xlogic.cc/downloads/)。所有制品均核对 GitHub 提供的 SHA-256 和构建来源。

Wrangler 上传后重新绑定自定义域名时返回 100117，命令非零退出。保留原有外部 DNS。独立读取部署状态确认版本 `b7e5056a-bb7f-4b05-9e6b-9464041f4e46` 承接 100% 流量，消息中的提交和 Actions 编号一致。部署脚本的 `verify_existing_worker` 和 `verify_site` 回读执行模块及 96 个网站文件，包括下载包，均与已验证制品一致。`scripts/verify-cloud.ts` 健康及未登录权限边界检查通过，健康接口返回 0.6.40。未用生产项目传输测试文件。

## SHA-256

| 对象 | 摘要 |
| --- | --- |
| 构建源 | `90b589d6f4d31a7c250a9785ffa6afc0232eadcccb2789ea0df0a248575ccaf7` |
| Worker index.js | `8f8bfae300e61122a3253a711511bfd509c7657550eb53cd0fb426b6540d0c46` |
| verified-web.zip | `1baedc572b51c318668a6d5720f716a9834aceb9cdb3cdcacce08fb01c911d67` |
| verified-worker.zip | `7055989ecf50a066c44419df21f98615748f92a2740e44c4e3b4b314047ee7da` |
| linux-ubuntu20.04.zip | `ab49c4de7fc84296387ebd9cc1e28e0d57c19ccabf830016e17be94f82f49152` |
| linux-debian12.zip | `f4e391eea6f99e4c4b74676959b782b06f3188a8ccba65f899f6e0cb31cae6e4` |
| linux-musl.zip | `f5f2cd6f60d190918e860636729d7848ac1ddca4305079529569806d17d6e069` |
| windows-x64.zip | `53433d0b69b2bebaec63eb564c5fe940052c4ec6671f23e990d69179efa05f40` |
| coc-0.6.40-linux-x86_64-debian12.tar.gz | `c02d3a323e2f0b42c89feaf3e14f8f46db4f7f5ca18a7c521fcf2fe8a15a2897` |
| coc-0.6.40-linux-x86_64-musl.tar.gz | `9996aafbd8d891f1042f014e882889fee934d78a3f5943507259e4fec4a7e032` |
| coc-0.6.40-linux-x86_64-ubuntu20.04.tar.gz | `f4325e59be925f1e44c5f157f3f425613879bbf361dee69edcb31f8d95efe4ac` |
| coc-0.6.40-windows-x64.zip | `7092604241da159a620356ee1c4339bf2179d0f7b113e35c9c60bf4f32adc905` |
| codex-over-cloudflare-0.6.40-source.tar.gz | `173f4faa8866b9c312184dca9711a451e65ed35bd80308da02c07915e2a907c2` |
| ubuntu Agent 运行中二进制 | `6e6361e06c0157ad3506ba943c4b2365433a4df36dd0ef28592b1dc9412cf6f6` |

## 本机 ubuntu Agent

通过 `scripts/deploy-agent.py --push --push-remote github` 推送源码。部署使用该次 Actions 的 linux-musl 制品，已核验摘要和来源。云端核验后对本机 ubuntu 的 coc-agent.service 启动空闲等待。首次检查时仍有一个运行中的会话，原版本 0.6.39。未使用强制重启选项。

等待期间，本机已有的自动更新器于 16:13 先安装 0.6.40，旧版 0.6.39 保存在 `coc-agent.previous`。16:13:50 部署脚本在确认空闲后再次安装相同的 0.6.40 制品并重启服务，脚本的时间戳备份也是 0.6.40。120 秒检查通过，服务已连接，运行进程的可执行文件 SHA-256 与 CI 制品中提取的 Agent 一致，提交和源码摘要匹配。未更新本机 CLI。
