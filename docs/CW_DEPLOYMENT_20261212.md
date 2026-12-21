# CW 0.6.34 部署记录

2026-12-12，源码提交 `29891697dd8e87e2eda1987fa71946b1832584c6` 的 [GitHub Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/48926992260) 通过 regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64。未发布新下载包或通知自动更新。

## 生产 CW

`scripts/deploy-cloud.py` 上传了同一构建的网页和 Worker。Cloudflare 在更新自定义域名时返回 100117，提示 `r.xlogic.cc` 已有外部管理的 DNS 记录，Wrangler 以失败状态退出。保留原有 DNS。随后独立核实生产版本 `a8c6a586-b765-4eca-984d-88d81125ec4f` 承接 100% 流量，健康接口返回 0.6.34，Worker 执行模块匹配 CI 产物。通过生产域名重新获取的 91 个公开文件逐字节匹配，包含原有 Linux 和源码 0.6.33、Windows 0.6.32 下载包。交互测试在本地和 CI 完成。

## 本机 Agent

`ubuntu` 用户的 `coc-agent.service` 仍运行 0.6.33。首次等待 30 分钟后检测到一个开启自动批准的会话，未重启。一次性用户服务 `coc-deploy-0634-2989169.service` 已核验同一 CI 制品，继续等待空闲，最长 24 小时。服务在空闲后备份、安装并验证 120 秒。超时不安装，主机重启后该等待服务不会恢复。最终状态见 `journalctl --user -u coc-deploy-0634-2989169.service` 及 deploy-agent 目录中的 `deployment.json`。

## SHA-256

| 制品 | 摘要 |
| --- | --- |
| verified-web | `3341e47f860a693186301014604c5436285d8d84c6ab4abd3d02c8ad1258dde1` |
| verified-worker | `122a3b55997b255c9011e512324f7999821c7cc0f570c924aa5f3f88e7c942c9` |
| Worker index.js | `96058cd0c18a52e7e54b5b1f0df774f82de5e5ecf7173e194805b9d9d150acfa` |
| linux-musl | `b6e89c494334af60cb3ff888a1425a478c3d6cfe6f0761a971b306b936b6d8e9` |
| coc-agent | `d551f5c7f09c011d69d7077d67476a5fa08a832192d476cb71f11f9a96c75e22` |

机器证据保存在 `.local/cw-0634-release/.local/` 的 deploy-cloud 和 deploy-agent 子目录，云端独立核验结果见 `verified-live.json`。

## 后续下载包升级

用户随后要求升级生产下载包。使用上述提交和 Actions 运行，执行 `scripts/deploy-cloud.py --target production --publish-downloads --apply`，未发送自动更新通知。发布时再次出现域名绑定错误 100117，保留现有 DNS。生产版本 `f9265150-302f-49ca-80db-49ae279ce493` 承接全部流量，健康接口返回 0.6.34，Worker 执行模块摘要不变。独立核验了 96 个公开文件。重新从 [生产下载页](https://r.xlogic.cc/downloads/) 获取的四个平台安装包及源码包与校验后的制品逐字节一致。先前的部署证据保存在 `48926992260-cw-before-downloads`。

文件 SHA-256 与 [校验清单](https://r.xlogic.cc/downloads/SHA256SUMS) 一致。

```text
a949e9e82f7ae1a05726fbe2e3b9892abab6b9c9ba00b1f0532d1601cb9221c0  coc-0.6.34-linux-x86_64-debian12.tar.gz
bf05d4aa9f9aa9c21640c5d4eed313e50a2093e3c6a613b2bf0d07cfddf37f97  coc-0.6.34-linux-x86_64-musl.tar.gz
bd837bc09257db5fcb6af81643bcf591805cc6af4f38fd09da64ee3d985456c5  coc-0.6.34-linux-x86_64-ubuntu20.04.tar.gz
1f27e68eab02f66a724f7e89b86c52f5f9439a0ef7bf89e62d7a9715495ec6ad  coc-0.6.34-windows-x64.zip
543aa8be1ee50d97045eedd7e3e2c71191028bb742aede1af83fd07eb6460709  codex-over-cloudflare-0.6.34-source.tar.gz
```
