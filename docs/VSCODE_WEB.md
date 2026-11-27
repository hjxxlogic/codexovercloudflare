# 在 CW 打开 VS Code Web

工作台的「打开 VS Code」在新窗口进入当前项目。编辑器以运行 coc-agent 的 Linux 用户身份读写文件、运行终端及安装扩展，可与 Codex 并行工作。同一台电脑上的每位用户分别使用自己的 Agent、Remote-SSH 安装目录和命名 Tunnel。项目路径只决定初始目录。

## 身份和连接

每个 Agent 使用独立 IDE 域名。CW 在当前浏览器会话下申请一次性票据，Worker 校验 Cloudflare Access 邮箱、当前个人身份对应的有效 CW 主机凭据。IDE 域名兑换票据前再次验证个人登录，然后设置仅对该域名生效的安全 Cookie。有该主机 CW 权限的个人用户可分别申请自己的票据。

浏览器的 IDE HTTP 请求和 WebSocket 经过 IDE 入口鉴权后，通过该 Agent 专属的 Tunnel 到达本机私有 Unix socket。连接期间定期复核授权，通过 CW 登出或撤销用户权限后关闭连接。编辑器首次使用时启动，同一 Agent 的多个窗口复用进程。

## 同机多用户

ubuntu 统一运行 cloudflared 并持有 Tunnel 凭据。x0 到 x9 分别运行自己的 Agent 和 Remote-SSH 用户目录中的 VS Code。每个用户有一条 Tunnel 和一个独立的私有编辑器 socket。系统级 socket 入口归 ubuntu 连接，转发进程以目标用户身份访问编辑器。

## 安装与配置

1. 每个用户先通过 VS Code Remote-SSH 登录一次。将仓库的 `scripts/start-vscode-web.py` 安装到该账号的 `~/.local/lib/coc/`，将 `examples/coc-vscode@.service` 安装到 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload`。Agent 配置增加 `"vscodeWeb": true`，重启后生效。模板绑定用户级 `coc-agent.service`，自定义服务名时同步调整。
2. 启动器选择最近安装的可用 Remote-SSH 版本。如果该版本带浏览器工作台，直接调用用户目录中的 `bin/code-server`。对于本机常见的无浏览器资源安装，调用配套的 `~/.vscode-server/code-<commit>`，以 `serve-web --commit-id <commit> --server-data-dir ~/.vscode-server` 启动。浏览器和 SSH 共用远端数据及扩展目录，分别建立连接。自定义 SSH 安装根目录可在用户 unit 中设置 `VSCODE_AGENT_FOLDER`，同时保留多个客户端版本时可用 `COC_VSCODE_COMMIT` 指定。微软的 CLI 首次使用可能要求该用户确认许可并下载同版本 Web 组件。用户可在 SSH 终端运行同一个 CLI 的 `--cli-data-dir ~/.vscode-server/cli serve-web --port 0` 完成首次确认，退出后从 CW 打开。
3. 系统管理员将 `examples/coc-ide-origin@.socket` 和 `examples/coc-ide-origin@.service` 安装到 `/etc/systemd/system/`。例如为 x0 创建 `/etc/coc-ide-origin/x0.conf`，内容为 `IDE_SOCKET=/run/user/<x0的UID>/coc-vscode-<Agent-ID>/editor.sock`，然后执行 `systemctl daemon-reload` 和 `systemctl enable --now coc-ide-origin@x0.socket`。入口路径由系统 systemd 管理，只有 ubuntu 能连接。systemd-socket-proxyd 以 x0 权限访问目标 socket；x0、x1 的后端都在各自模式 0700 的运行目录。上述两个实例模板分别以系统用户名和 Agent ID 为参数。
4. ubuntu 为该 Agent 准备一条命名 Tunnel。先保护源站域名，再发布其 DNS 记录。源站 Access 应用仅通过 Service Auth 放行此实例的专属服务令牌，Tunnel 也验证该应用的 AUD。给源站加 WAF Block 规则，限制只有受信任 Worker 所在 zone 发起的子请求可以到达，以免项目内的端口预览服务接触源站请求头后直接访问源站。下例中的源站域名应由部署方替换，`example.net` 指实际 Worker zone。此 zone 的 Worker 由同一管理员控制。[WAF 子请求字段](https://developers.cloudflare.com/waf/custom-rules/use-cases/block-worker-subrequests/) · [Tunnel 路由](https://developers.cloudflare.com/tunnel/concepts/routing/)

```text
(http.host eq "x0-origin.example.net" and cf.worker.upstream_zone ne "example.net")
```

以下为 ubuntu 的 cloudflared 配置结构。每套 connector 使用独立配置和凭据，以 ubuntu 身份运行 `cloudflared tunnel --config <配置路径> run`。本机回程使用内核 Unix socket 权限。[源站参数](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)

```yaml
tunnel: <Tunnel-UUID>
credentials-file: /home/ubuntu/.cloudflared/<Tunnel-UUID>.json
ingress:
  - hostname: x0-origin.example.net
    service: unix:/run/coc-ide-origin/x0.sock
    originRequest:
      access:
        required: true
        teamName: <Zero-Trust-team>
        audTag: [<源站应用-AUD>]
  - service: http_status:404
```

5. 给用户入口配置指向同一 Relay Worker 的 HTTPS 域名或通配路由，例如 `*.ide.example.net/*`，设置对应的代理 DNS 和覆盖该层级的 TLS 证书。此域名使用个人登录的 Access 应用。Worker 的 `IDE_DOMAIN` 设置为 `ide.example.net`，`IDE_ACCESS_AUD` 设置为个人 IDE 应用的 AUD，沿用 CW 的 `ACCESS_TEAM_DOMAIN`。源站域名位于该通配路由之外。Worker secret `IDE_ORIGINS` 存储如下 JSON 映射；示例值只用于说明格式。每条映射使用唯一的 label、源站和令牌。

```json
{
  "<x0 的 Agent ID>": {
    "label": "x0",
    "hostname": "x0-origin.example.net",
    "clientId": "<该源站 Access 服务令牌 ID>",
    "clientSecret": "<该源站 Access 服务令牌 secret>"
  }
}
```

6. 沿用网站中已有的 CW 主机访问授权。用户通过 CW 登录后，在项目工作台点击「打开 VS Code」。新窗口完成身份核验并等待编辑器健康检查，失败时可检查对应用户的 `journalctl --user -u coc-vscode@<Agent-ID>.service` 和 ubuntu 的 Tunnel 日志，然后从 CW 重试。

启动票据有效期最长 60 秒，只能兑换一次。IDE 会话最长 8 小时，并受原 CW 凭据到期时间限制。HTTP 每次重新授权，已升级的 WebSocket 每 30 秒复核。通过 CW 登出或移除该主机登录会使相应 IDE 会话失效。仅关闭窗口会保留用户服务，以便下次继续使用。浏览器界面的本地偏好由当前浏览器保存。

## 双账号验收

分别以 x0 和 x1 的 CW 授权用户登录，打开各自工作区，在集成终端用 `id -un` 确认系统身份。检查编辑、保存、刷新、扩展界面和与 Codex 并行运行。用另一账号打开复制的启动链接和编辑器地址应返回拒绝；同一票据第二次兑换也应被拒绝。CW 登出后在原 IDE 窗口尝试文件操作，等待一次复核后验证原终端连接已关闭。普通浏览器直接请求源站应被拦截，x1 无法连接 x0 的本机 socket。

## 发布和验证

使用 `python3 scripts/provision-ide-origin.py --help` 查看按 Agent 发布的参数。`--publish` 配置 Tunnel、源站 DNS、个人 Access 应用和 Worker 自定义域名。它从 CW 引用现有的可复用个人策略。每个 Agent 使用独立的私有 `--state` 目录，同一生产 Worker 的所有 Agent 共用一份私有 `--bindings-state` 文件来保留各个源站映射。部署账号集中持有这两类文件。

发布脚本等待新域名完成 TLS 握手并跳转至登录页。首次打开会加载该 VS Code 版本的前端。浏览器私有缓存可复用工作台脚本、样式和翻译七天。文件、端口预览和票据响应使用 `no-store`。终端的交互延迟受 WebSocket 到主机的往返时间影响。

### 批量接入同机账号

ubuntu 可使用 `python3 scripts/deploy-ide-users.py --help` 的批量入口。脚本读取每个账号现有配置中的 Agent ID 和 Relay 域名，安装由目标账号执行的工作台和 socket 服务，并为每个 Agent 建立独立命名 Tunnel。各账号继续使用自己的 `~/.vscode-server`、扩展目录和 CW 主机授权。通过 `--web-bundle` 指定已解包的微软 Linux Web 版本，可从同一份安装包为多名用户安装。

管理员确认适用的 VS Code Server 许可后，可显式传入 `--accept-server-license-terms`。Agent 更新使用现有部署脚本复核空闲状态、备份及验证 Relay 连接。`--defer-until-idle` 将这一步交给该账号的持久化用户 unit `coc-ide-install-when-idle.service`，成功后会在用户目录生成验证标记。已完成云端配置的账号可通过 `--resume-local` 单独恢复本机安装。部署凭据由 ubuntu 保管。
