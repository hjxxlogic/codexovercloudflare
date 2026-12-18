# CW 与本机 Agent 0.6.39 部署记录

2026-12-18（北京时间），部署源提交 [42cef8f845ecbdbfa44528ca7f3ef461f506a320](https://github.com/hjxxlogic/codexovercloudflare/commit/42cef8f845ecbdbfa44528ca7f3ef461f506a320) 位于 GitHub 分支 `ci/shared-notes-0639`。[Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/50243357543) 的 regression、sanitizers、Ubuntu 20.04、Debian 12、linux-musl、windows-x64 均成功，分支构建跳过 publish-release。共享备注和重启恢复均包含在此提交中。恢复逻辑在 Agent 每次启动时执行。

## 生产 CW

使用 `scripts/deploy-cloud.py --target production --run-id 50243357543 --apply` 部署。Wrangler 上传后报告域名绑定错误 100117，保留现有外部 DNS。独立回读确认版本 `22d78574-a650-4179-a2cc-f16b3a4b541a` 承接 100% 流量，健康接口报告 0.6.39，执行模块和 91 个公开文件均与暂存内容匹配。保留原下载包 0.6.37，未发送升级通知。

## 本机 Agent

ubuntu、x0 至 x9 共 11 个用户的 coc-agent.service 均已备份、安装并启动 0.6.39。x2 首次读取启动身份失败，脚本回滚后重试成功。x9 交接了 3 条旧版活动会话记录。未升级远端主机或 CLI。

GitHub 匿名 API 达到限额，使用已保存的 GitHub Actions 页面公布的制品摘要和同一运行的作业记录，经 GH-Proxy 获取公开制品。调用部署脚本的解包、安装和备份流程。按本次直接安装要求，现场临时允许 0 秒观察期，重试时等待 systemd 进程切换到目标可执行文件。安装结束后撤回临时脚本调整，仓库仍默认观察 120 秒。记录了启动时进程身份，未做后续稳定性、中继握手或生产任务继续执行核验。未向生产会话发送测试消息。

本地测试使用模拟 Codex，覆盖正常重启、异常退出、空闲恢复和中断任务自动续办。一次浏览器回归中撤销授权后服务已返回 401，但撤销提示等待超时，重跑和最终 CI 通过。机器证据位于忽略目录 `.local/cw-0639/.local/` 中对应运行编号的 deploy-cloud 和 deploy-agent 子目录。

## SHA-256

| 对象 | 摘要 |
| --- | --- |
| 构建源 | `c7b084170eafd7f4f91237ae339e3cf1129ae54eee5e43a0b26dbfb075765298` |
| verified-web | `e8cff2248f4271eecb340abfc8b0f1eb3649c4c4339a149adfa7bd74465451d0` |
| verified-worker | `85021948c30cac2e877dca29cc293c648c27e4c9d27b0e37f19b87f81f22973f` |
| Worker index.js | `0ac786525ccf6ba7b311db5a9cd5cabfb7822cee1ff808da03ef2ad2c1c0ebc4` |
| linux-musl | `4b4fb7c99f2a789706d9359a994f30f962b070c4458c4d36eac56980890079b9` |
| coc-0.6.39-linux-x86_64-musl.tar.gz | `ebf9bfa9fce6643e450199f050534f0bc1f93789270a8b5b7ae2c695cb785b49` |
| coc-agent | `67d5fefe889e60c4947a7e022c735c5da542a6e43822f626879fad285e5bfb8e` |

## 生产下载包更新

15:46（北京时间），按后续要求使用 `scripts/deploy-downloads.py` 将[生产下载页](https://r.xlogic.cc/downloads/)更新至 0.6.39。四个平台均来自上文同一提交和 Actions 运行。核对 GitHub 制品摘要与包内构建身份后上传，未发送更新通知。

Wrangler 在配置域名时报告 100117，保留原外部 DNS。独立回读确认 Cloudflare 版本 `888c09b9-b325-4b72-bbbb-90f142e2f835` 承接全部流量，健康接口正常，96 个线上文件与暂存内容一致。Worker 模块及下载目录以外的网页内容与更新前一致。证据位于忽略目录 `.local/cw-0639/.local/deploy-downloads/50243357543/verified-live.json`。

[下载文件的 SHA-256](https://r.xlogic.cc/downloads/SHA256SUMS) 如下。

```text
59ec6e79748bdb30d110ca720afc587cf6e0ed646e067c5f4777afa3d77f92c3  coc-0.6.39-linux-x86_64-debian12.tar.gz
ebf9bfa9fce6643e450199f050534f0bc1f93789270a8b5b7ae2c695cb785b49  coc-0.6.39-linux-x86_64-musl.tar.gz
0955133b2b43b3d6910b48e72182d71891832a965f1b000217677f2052daa2b4  coc-0.6.39-linux-x86_64-ubuntu20.04.tar.gz
a4aeb0faa40a84906ae1af32e9170a56f2c75303aeb063e7e335950e179fb4a4  coc-0.6.39-windows-x64.zip
50092d7799d0f643a1025675f7785c479558538e02c5b560a9b2204106794e3b  codex-over-cloudflare-0.6.39-source.tar.gz
```
