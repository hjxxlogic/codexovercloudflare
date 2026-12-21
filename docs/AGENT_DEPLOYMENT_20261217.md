# Agent 0.6.37 部署记录

2026-12-17（北京时间），源提交 `a332ee88111aabe2f20dd5b05f68a85609be3519`。[GitHub Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/49968086185) 成功。逐项核对 regression、sanitizers、Ubuntu 20.04、Debian 12、linux-musl、windows-x64 均通过。分支构建跳过 publish-release。此次范围仅限 Agent，未发布 Worker、网页、CLI 或 GitHub Release。

| 校验对象 | SHA-256 |
| --- | --- |
| GitHub linux-musl 产物 | `4c7d84fdb7568c123f80536896addb26d45bb721b57ca7dd80025d79e89003d9` |
| coc-0.6.37-linux-x86_64-musl.tar.gz | `174e7695ef17b17e127e487a2a92722096e6ca8da018cfe22f5b8281251ded26` |
| coc-agent | `788d02519c24307e0c6ef7f2123fe59208d4d7d44f4ea64b6922ad1f1a15b15d` |

## x9 故障处理

历史清理按事件序号检查引用时反复扫描外部条目，导致单核 CPU 持续满载。经授权重启，旧进程退出超时后由 systemd 强制结束，两个运行中会话及一个空闲会话随后标记为失败。重启后负载复现。经授权在线添加 `external_items(seq)` 与 `streams(seq)` 索引，数据库完整性检查通过。清理查询实测约 1.4–1.7 毫秒，随后一分钟平均 CPU 为 0.22%。升级前 x9 已有相同索引。此次修复保留会话列表并发限制。

## 部署进度

截至 12:15，使用 `scripts/deploy-agent.py` 逐个检查空闲状态，未启用强制重启。安装前备份运行中的二进制，启动后核对构建身份并验证 120 秒内进程稳定、Relay 握手成功。

| 目标 | 状态 |
| --- | --- |
| x0、x1、x2、x4、x5、x7、x8 | 已升级到 0.6.37。复核运行中二进制摘要与上表一致，两个 SQLite 索引均存在，quick_check 通过 |
| ubuntu、x6、x9、racknerd 上的 hj | 0.6.36，等待空闲 |
| x3 | 0.6.33，等待空闲 |

等待中的目标由本机 systemd 用户临时服务分开检查，最长等待 7 天。机器重启、用户管理器停止、远端访问中断或超时可能使等待终止。每个目标的最新结果保存在本机忽略目录 `.local/deploy-0637/<账号>/49968086185/deployment.json`，以 `applied` 和 `installation` 验证记录为准。未执行对现有任务的自动重放。

## 网站下载包

12:31（北京时间）将[生产下载页](https://r.xlogic.cc/downloads/)更新至 0.6.37。四个平台和源码来自上文同一提交与 CI 运行。使用独立部署目录中的脚本扩展核对线上版本、Worker 模块和 96 个站点文件，确认应用、协议及配置源码未变，允许原生包与网站使用不同的源码提交。Cloudflare 版本 `46f781d8-370a-4188-ad66-3263ce0c0f23` 已接收 100% 流量。保留现有 Worker 代码及下载目录以外的网页文件。未发送更新通知。

线上下载页、版本清单、用户手册、校验清单与五个归档均已回读并逐个核对 SHA-256。

```text
37301f3e8de633741d2783daf6d885409ba9f1530bdec5f8e38045d020aaacec  coc-0.6.37-linux-x86_64-debian12.tar.gz
174e7695ef17b17e127e487a2a92722096e6ca8da018cfe22f5b8281251ded26  coc-0.6.37-linux-x86_64-musl.tar.gz
8b8624e77e3eda8298d7fa60c6a79c2906e1ed1dc794450b328f516f69176a69  coc-0.6.37-linux-x86_64-ubuntu20.04.tar.gz
dd02f41b23696bf253ebdb02208406f4853f4bb694c89eb0a5291ed3c54fc328  coc-0.6.37-windows-x64.zip
a6491b68b4260cf67c2ed7d9c23cf343c8aab1cf2955b7f4191c51d1e58cde17  codex-over-cloudflare-0.6.37-source.tar.gz
```

## x3 和 x9 强制升级

14:19，经授权仅对 x3 和 x9 取消空闲等待并使用 `--allow-restart-active`。x3 从 0.6.33、x9 从 0.6.36 升至上文通过 CI 的 0.6.37。已备份旧二进制，两个进程的 SHA-256 均与上表一致，Relay 连接和 120 秒稳定性验证通过。重启前无运行中任务，x3 的两个和 x9 的三个空闲会话关闭，未新增失败会话。两个数据库的 quick_check 均通过，两个序号索引均存在。
