# VS Code Web 部署记录

2026-11-27，按用户要求从本地提交 `e3c9f701cfa41dc563900b16f0ff2f25bbbf6ee5` 构建并部署，跳过 GitHub Actions。目标为 ubuntu 的活动 Agent 及其配置中登记的 Relay `https://r.xlogic.cc`。

| 组件 | 部署结果 |
| --- | --- |
| Worker / CW | Cloudflare 版本 `174eaa64-a795-4323-ad99-e6a9aad1f1f3`，健康检查及线上静态文件逐字节校验通过 |
| Worker 模块 | `sha256:a62682876dce5e3e94084d7c505d4d8de2e5a6f2eebde0d5c133eac8bda4ef34` |
| ubuntu Agent | Linux 本地构建 SHA-256 `1edc6b27e78506e881b0a0da4d017678f5583a3971585a42a960d94552426459`，脚本确认空闲、备份并替换，随后确认服务重新连接 |
| 本机编辑器 | 已安装用户级 unit 和匹配的 Remote-SSH Web 缓存。启动已安装的 unit 后，私有 socket 返回 HTTP 200 和真实工作台 HTML，验证实例已结束 |
| 线上未登录请求 | 仅用共享 Access 入场凭据访问启动接口，返回 HTTP 401 `UNAUTHORIZED` |
| 公网 IDE | 首次部署时目标区 DNS 和 WAF API 返回 HTTP 403。后续进展见下表 |

同日从提交 `30e447ae659a1b9c6cc2ce43324d0282f95b8068` 本地构建并更新 Worker，按要求跳过 GitHub Actions。此版本按当前用户的 CW 主机授权签发 IDE 票据。

| 组件 | 部署结果 |
| --- | --- |
| Worker / CW | 已发布至 `r.xlogic.cc`，版本 `15d1fc47-ac03-4ee3-9633-8b680423b714`，Worker 模块 SHA-256 为 `c4db227c5f87244ae106f4e092547bc5dc76ac1fb7fcacdaaaac7df8a90cae64`。线上健康检查通过，公开静态文件与构建产物逐字节一致 |
| ubuntu Tunnel | 已创建命名 Tunnel，ubuntu 用户服务已启动，cloudflared 日志确认已注册四条连接 |
| 源站保护 | 已验证目标区 DNS 权限，已创建并回读源站 WAF 规则。使用 Wrangler 登录凭据及提供的 API Token 创建专用 Access 服务令牌均返回 HTTP 403 |
| 线上验收 | 源站 DNS 和 Worker 的 IDE 绑定待启用。从 CW 登录后打开工作台及跨账号拒绝访问仍待线上验证 |

更新部署令牌后，已发布 ubuntu 的 IDE。源站使用独立 Service Auth 策略和 Tunnel AUD，服务令牌到期于 2027-11-27 01:57:38 UTC。该 Worker 的 IDE 应用复用 CW 的个人登录策略。

- `ubuntu.ide.xlogic.cc` 新证书生效后，公网 TLS 校验成功，匿名访问返回 HTTP 302 并跳转至个人 Access 登录页。
- 直接访问源站返回 HTTP 403。用户从 CW 点击后，ubuntu 的编辑器服务按需启动，私有 socket 返回 HTTP 200，用户确认线上工作台可用。真实第二账号的拒绝访问尚未验证，自动化覆盖了账号不匹配、票据重放和授权失效。
- ubuntu 到 Cloudflare 洛杉矶机房的四条 QUIC 连接采样时平滑 RTT 为 258–272 毫秒。当前版本工作台主脚本的解压大小为 25,159,435 字节。

部署脚本的原始证据在本机忽略目录 `.local/deploy-agent/` 和 `.local/deploy-cloud/`。配置步骤见 [VS Code Web](VSCODE_WEB.md)。

### x0 至 x9

从提交 `fff7b51217b4276506bad19d41971db89c8f3e4d` 发布缓存优化，跳过 GitHub Actions。Worker 版本 `5d8c9554-1cee-48a5-a116-c8c0c0ab5e49` 的健康检查和静态文件校验通过。随后经 Wrangler 合并发布 ubuntu 和 x0–x9 共 11 个 Agent 的独立源站映射。

| 验证 | 结果 |
| --- | --- |
| 登录及源站隔离 | x0–x9 的公网 IDE HTTPS 均跳转到现有个人 Access 登录页，直访各自源站均为 HTTP 403 |
| 本机隔离 | x1 访问 x0 的转发 socket 和编辑器私有 socket 均被操作系统拒绝 |
| 工作台 | x0、x1、x2、x4–x9 已安装同一份已验证 Agent，通过各自 ubuntu 入口 socket 读取到工作台 HTML。微软 Web 组件安装在各用户目录，版本为 `661626d0e72f97806550790a98fb87116c9db825` |
| x3 | 用户要求保留活动会话，已启动持久化空闲更新任务，其 Tunnel、TLS 和 Access 均已验证 |
| 浏览器 | ubuntu 由真实 CW 登录用户确认打开成功。其他账号的验证覆盖服务、真实编辑器 HTTP 和匿名边界，未逐一使用个人身份登录浏览器 |

ubuntu 用户报告启动页短暂显示 “The editor failed to load”，随后在原窗口进入工作台。检查该版本的 HTML 确认启动提示由 10 秒 CSS 定时器显示。本机服务返回的主页面、翻译脚本和主脚本均为 HTTP 200，页面脚本 nonce 与 CSP 响应头一致。

### 0.6.27 单主机名入口

按用户要求跳过 GitHub Actions，从干净提交 `9fcbbbcebd5f525a081bc5c9a71b1f3198aa3bf0` 本地构建并部署到生产主站。Worker 版本为 `a31f9ed2-1d3c-4a34-9999-8b04f54bf68a`，模块 SHA-256 为 `71bb2c9298c1fa8014a0eae46313cf2c8ab41cced28da0b64c0ac977061586b4`。主站健康接口返回 0.6.27，部署脚本逐字节核对了公开资源。下载页继续提供先前的原生发行包。

ubuntu 和 x0–x9 的 11 个运行中 Agent 均核对为上述提交的 0.6.27，安装包 SHA-256 为 `45145329774ebefd68ab522b936712cca1806ec18d19d4900709d62a6f1bae44`。安装时检查了 Agent 空闲状态并备份二进制。x0–x4 首次未在验证窗口内完成握手，脚本回滚，重试后全部通过。逐账号通过私有 socket 请求 `/ide/<Agent ID>/` 均获得包含对应路径前缀的真实工作台 HTML。

线上仅持 Access 入场凭据访问主站 IDE 路径得到 HTTP 403 `ACCESS_USER_REQUIRED`。本版个人登录后的双身份隔离和编辑保存由本地 Chromium 验证，生产验证未使用个人登录会话。

### IDE 能力刷新修复

生产 Worker 从提交 `62914ed97ce7a74fde58600f5ef52e5736596fb7` 本地发布，按要求跳过 Actions。Cloudflare 版本 `b247906b-7415-47d4-9430-6324fe8bb005`，Worker 模块 `sha256:279ec19a8c84ddfa83531dc761a30f08f5393eb7b02544e60d016c13e3783b10`，主站健康检查和公开资源校验通过。495 项 Vitest 通过，包括旧连接恢复及真正不支持 IDE 转发的 Agent。使用 ubuntu、x0–x9 各自凭据查询生产 Relay，11 个在线连接均返回 `vscodeWeb=true`、`ideRelay=true`。本次生产复核覆盖启动时的能力判断，未使用个人浏览器会话。

### 2026-11-29 旧公网域名退役

从生产 Worker 解绑 `ubuntu.ide.xlogic.cc` 和 `x0.ide.xlogic.cc` 至 `x9.ide.xlogic.cc` 共 11 个自定义域名。Cloudflare 同步移除了对应的 11 条 AAAA 记录。复查时该后缀下的 Worker 自定义域名、路由和 DNS 记录均为空，Google Public DNS 对这 11 个域名的 A 和 AAAA 查询均返回 `NXDOMAIN`。

清理前后，`r.xlogic.cc/downloads/` 均返回 HTTP 200，匿名访问 `r.xlogic.cc/ide/ubuntu/` 均返回 HTTP 302 并跳转到 Cloudflare Access 登录页。生产 Worker 的 `IDE_RELAY` 绑定通过回读验证。本次线上复核覆盖入口与登录跳转，工作台未使用个人身份重新验收。清理前的配置快照保存在本机忽略目录 `.local/vscode-web-verification/`。
