# ubuntu Agent 长任务历史修复部署

2026-12-21 11:32（北京时间），仅更新本机 `ubuntu` 的用户级 `coc-agent.service`。版本号仍为 0.6.39，运行提交从 `42cef8f` 变更为 `b10f95b114ce1a697c02fbf91ac10c7f7a2b3256`。未发布 Worker、网页或发行版，未更新其他用户或 CLI。

[GitHub Actions checks](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/50717871459) 的 regression、sanitizers、Ubuntu 20.04、Debian 12、linux-musl 和 windows-x64 均成功。部署脚本推送后因公开 API 配额分阶段等待，指定同一运行编号完成制品校验与安装。此前未通过检查的提交未部署。

| 校验对象 | SHA-256 |
| --- | --- |
| GitHub linux-musl.zip | `d642dfecca9d3c25cc04c108813fdb876e6e8fca0531c0565d9a82894ca4499b` |
| 运行中的 coc-agent | `a8abc215d60112079db099e93b40ebab9e7c635ab8f38ff0d9879a14cb620e75` |
| sourceDigest | `0f027f3b5999b53684a562fe2cfdbc1297b4e9ea4cd04dfdb2dcf1f9609426b1` |

使用 `scripts/deploy-agent.py --local --long-task-history --apply`，目标空闲后备份二进制及配置。对比备份仅 historyStorage 变化，数据库生效值为全局 2 GiB 和 1,000,000 条，单会话 512 MiB 和 256,000 条。服务已重连 Relay，120 秒内 PID 稳定，未观察到历史背压。部署证据留在本机忽略目录 `.local/active-history/.local/deploy-agent/50717871459/`。

本地隔离压力测试使用 650 批合成流式输出，逐批回读正文一致，回收 41,600 条重复原始事件，最终逻辑占用约 196.3 MiB。线上未提交模型任务或重放已中断的请求。实际长任务仍需观察，持久历史和预留耗尽硬额度时仍会停止任务并报告不完整。
