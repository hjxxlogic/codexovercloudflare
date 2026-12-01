# 在 CW 打开 VS Code Web

工作台的「打开 VS Code」在新窗口进入当前项目。编辑器以运行 coc-agent 的 Linux 用户身份读写文件、运行终端及安装扩展，可与 Codex 并行工作。同一台电脑上的每位用户分别使用自己的 Agent、Remote-SSH 安装目录和私有编辑器 socket。项目路径只决定初始目录。

## 身份和连接

CW 和 IDE 共用一个 HTTPS 主机名。登录 CW 并点击「打开 VS Code」，浏览器进入当前站点的 `/ide/<Agent ID>/`。Worker 用 CW 的 Access 应用验证个人邮箱，Registry 将一次性票据和 IDE 会话绑定到该身份和目标主机。浏览器仅在该 Agent 的路径下发送 IDE Cookie。另一台电脑使用不同身份登录时，复制链接或更改路径都不能取得目标主机的权限。各路径共享浏览器源。

浏览器的 IDE HTTP 请求和 WebSocket 经过 IDE 入口鉴权后，由该 Agent 对应的 Durable Object 经独立的出站 WebSocket 转发到本机私有 Unix socket。连接期间定期复核授权，通过 CW 登出或撤销用户权限后关闭连接。编辑器首次使用时启动，同一 Agent 的多个窗口复用进程。

## 同机多用户

x0 到 x9 分别运行自己的 Agent 和 Remote-SSH 用户目录中的 VS Code。每个 Agent 只能打开自己在私有运行目录中的 editor.sock。Worker 根据已验证的主机权限，将路径中的 Agent ID 映射到对应的 DO。

## 从 CW 安装和升级

支持此功能的 Linux Agent 内置安装器。主机管理员以已验证的个人邮箱登录 CW，在项目工作台或移动端菜单打开「管理 VS Code Web」。阅读微软许可并勾选后点击「安装并启用」。下载、校验和启动在目标账号下继续运行，重新打开面板可查看状态。启用后用「打开 VS Code」进入当前项目。升级时再次确认许可，保存正在编辑的文件后点击「升级到最新稳定版」。

目标账号需要可用的 systemd 用户服务、Python 3.8+、tar、curl、timeout 和微软 Linux x64 或 arm64 Web Server 所需的运行库。主机需要能通过 HTTPS 访问微软更新和下载服务。安装器独立获取 Web 版本，首次安装无需 Remote-SSH。已下载版本保存在 `~/.local/share/coc/vscode-web/`，编辑器数据和扩展沿用用户配置。失败详情见目标账号的 `journalctl --user -u coc-agent.service`。旧版 Agent 可继续打开已配置的编辑器，升级 Agent 后可在 CW 中管理安装。

## 手动安装与配置

1. 每个用户先通过 VS Code Remote-SSH 登录一次。将仓库的 `scripts/start-vscode-web.py` 安装到该账号的 `~/.local/lib/coc/`，将 `examples/coc-vscode@.service` 安装到 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload`。Agent 配置增加 `"vscodeWeb": true`，重启后生效。模板绑定用户级 `coc-agent.service`，自定义服务名时同步调整。
2. 启动器选择最近安装的可用 Remote-SSH 版本。如果该版本带浏览器工作台，直接调用用户目录中的 `bin/code-server`。对于本机常见的无浏览器资源安装，调用配套的 `~/.vscode-server/code-<commit>`，以 `serve-web --commit-id <commit> --server-data-dir ~/.vscode-server` 启动。浏览器和 SSH 共用远端数据及扩展目录，分别建立连接。自定义 SSH 安装根目录可在用户 unit 中设置 `VSCODE_AGENT_FOLDER`，同时保留多个客户端版本时可用 `COC_VSCODE_COMMIT` 指定。微软的 CLI 首次使用可能要求该用户确认许可并下载同版本 Web 组件。用户可在 SSH 终端运行同一个 CLI 的 `--cli-data-dir ~/.vscode-server/cli serve-web --port 0` 完成首次确认，退出后从 CW 打开。
3. 部署带 `IDE_RELAY` 绑定和迁移的 Worker，并更新目标 Linux Agent。浏览器入口沿用 CW 的 HTTPS 域名和个人 Access 应用。新增 Agent 时只需配置主机授权。启动器自动为两种 VS Code 启动方式传入 `--server-base-path /ide/<Agent ID>`。
4. 在 CW 中打开项目并点击「打开 VS Code」。若打开失败，检查 Agent 日志与 `journalctl --user -u coc-vscode@<Agent-ID>.service`。首次打开时，HostRelayDO 通知 Agent 启动用户服务，并交付 15 秒内有效的一次性回程票据。

遇到 Worker 升级前建立的连接，Relay 会在原连接上重新查询 Agent 的 IDE 能力。使用当前主机的 Agent 凭据访问 `GET /api/v1/agent/status?ide=1` 可核对在线连接声明的 `vscodeWeb` 和 `ideRelay`。

启动票据有效期最长 60 秒，只能兑换一次。IDE 会话最长 8 小时，并受原 CW 凭据到期时间限制。HTTP 每次重新授权，已升级的 WebSocket 每 30 秒复核。通过 CW 登出或移除该主机登录会使相应 IDE 会话失效。仅关闭窗口会保留用户服务，以便下次继续使用。浏览器界面的本地偏好由当前浏览器保存。

## 双账号验收

分别以 x0 和 x1 的 CW 授权用户登录，打开各自工作区，在集成终端用 `id -un` 确认系统身份。检查编辑、保存、刷新、扩展界面和与 Codex 并行运行。用另一账号打开复制的启动链接和编辑器地址应返回拒绝；同一票据第二次兑换也应被拒绝。CW 登出后在原 IDE 窗口尝试文件操作，等待一次复核后验证原终端连接已关闭。检查 x1 无法连接 x0 的本机 socket。

## 从独立 IDE 域名迁移

为目标 Linux 用户安装新版启动器。若旧编辑器服务正在运行，在该用户保存并结束编辑后重新启动对应的 `coc-vscode@<Agent-ID>.service`，使路径前缀生效。部署新版 Worker 后，从 CW 重新打开编辑器。原先用于路由的 `IDE_ORIGINS` 和独立 IDE Access AUD 已退出请求流程。如果仍保留旧的 `IDE_DOMAIN`，访问旧子域名会返回 HTTP 410 并提示从 CW 打开。验证新入口后，可退役旧 IDE 域名、Tunnel 和源站服务令牌。

浏览器可私有缓存该编辑器版本的工作台脚本、样式和翻译七天。文件、端口预览和票据响应使用 `no-store`。

### 批量接入同机账号

ubuntu 可使用 `python3 scripts/deploy-ide-users.py --help` 的批量入口。脚本读取每个账号现有配置中的 Agent ID 和 Relay 域名，安装目标账号的工作台服务，默认使用 DO 转发。各账号继续使用自己的 `~/.vscode-server`、扩展目录和 CW 主机授权。通过 `--web-bundle` 指定已解包的微软 Linux Web 版本，可从同一份安装包为多名用户安装。

管理员确认适用的 VS Code Server 许可后，可显式传入 `--accept-server-license-terms`。Agent 更新使用现有部署脚本复核空闲状态、备份及验证 Relay 连接。`--defer-until-idle` 将这一步交给该账号的持久化用户 unit `coc-ide-install-when-idle.service`，成功后会在用户目录生成验证标记。批量安装仅操作目标账号的本机文件与服务，所需参数见脚本的 `--help`。

直接以目标账号运行单用户安装器 `scripts/install-ide-user.py` 时，可以用 `--installed-agent` 指定 `coc-agent.service` 正在使用的绝对二进制路径。候选 Agent 仍需来自已通过完整 CI 的制品。
