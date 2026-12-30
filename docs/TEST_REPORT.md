# 测试说明

## MCP 二进制传输

本地 Linux 的 `native-uploads` 读取 1 GiB 稀疏文件最后一字节，拒绝再多一字节的文件，验证四笔满额上传预留。`./build/coc-upload-tests --large` 在 512 MiB 处重放 begin 并查询偏移，完成 1 GiB 原生上传、SHA-256 校验和逐块读回。Chromium 使用 24 MiB Blob 检查 IndexedDB 重启恢复和摘要。`npm run test:opaque` 通过真实 Worker、Agent 和 Python 传输脚本往返校验 21 MiB 加 1 字节随机数据，并检查非对齐断点、偏移冲突、链接方向、完成失效和撤销授权。此处未进行 1 GiB 完整网络传输或生产部署。

`npm run test:ui:navigation` 检查设置中的 MCP 协作者、授权项目 ID 和路径、切换协作者后重置项目选择。 `tests/mcp-project-access.test.ts` 检查最近调用记录、失效授权隔离和权限保存时忽略客户端传入的活动数据。

`native-operations` 在满额确认后显式触发压力清理，验证清理前取得的请求标识已过期，重新取得的标识可使用释放的容量。

工具展示浏览器测试显式指定 Vite 依赖扫描入口并关闭测试页热更新，防止依赖优化重载打断交互断言。

## 活动任务历史回收

`native-history-source` 覆盖运行中内联与分块正文、未完成条目、旧版本、改写内容、预留不变、跨读者拒绝、Unicode 分页、迟到增量、重启及空闲命令输出。原生 Agent 集成测试在普通缓存额度下验证完成正文可提前回收，文件开始事件保留零缓存压力测试。

`native-history-budget` 的 `active_journal_cleanup` 在 128 KiB 测试预算中制造 4 KiB 缺口，验证重新预留、历史快照、继续追加、终止预留和真实超限拒绝。`tests/deploy-agent-recovery.py` 检查配置备份权限、原文恢复、已有更大预算与其它字段保留。

## 项目历史目录

旧版 Codex 两页历史用例验证第二页返回后，另一种归档状态中没有匹配旁支的页面不会产生额外游标。

native-thread-management 覆盖多级子目录、相似前缀、越界软链接、来源过滤、跨页旁支及归档状态不同的父子对话。2026-12-18 本地 CTest 16 项、原生线程端点、部署脚本 22 项和会话列表 4 项通过。使用新版 C++ 目录实现连接 x9 的 Codex 0.178.0 只读核验，DMR_AI_Write 返回两条主对话，tmpwork 返回两条主对话及两条旁支，另有归档主对话和旁支各一条。未调用模型。

## Agent 重启恢复

`tests/native-operations.ts` 使用模拟 Codex、真实 Agent 和临时 SQLite，验证 SIGTERM 和 SIGKILL 后只恢复打开的 CW 线程，中断任务收到一次进度核对指令，空闲线程不触发任务，自动批准保持关闭。`tests/web-workspace-state.test.ts` 检查网页选中恢复后的同项目同主机线程。部署回归 `python3 tests/agent-deploy.py` 检查旧版交接记录。

## CW 共享备注

`tests/native-thread-management.ts` 经加密通道测试跨身份读写、模式隔离、线程校验、重复请求、版本冲突、清空、归档和永久删除。`tests/session-notes.test.ts` 与 `tests/session-history.test.tsx` 检查字节上限、合并行、版本选择与悬浮顺序。`tests/e2e.ts` 在 Chromium 中保存备注，刷新后从会话信息页读回并清空。

## 历史清理的序号索引

`native-retention` 检查新库的两个索引，并删除索引后重开数据库，验证两个表都恢复以 `seq` 开头的完整索引。用临时库模拟 2116 条待检查事件和 15181 条外部条目，间隔超过一秒调用原生历史订阅。无索引时两次耗时 660 和 637 毫秒，建索引后三次为 5、3、3 毫秒。耗时仅供对比，测试不设机器相关的时间门槛。

## MCP 项目授权恢复

用当前修订号提交旧标签页的细分权限，复现 `Invalid request fields`。修复后断言响应提示刷新，且重新读取时授权内容和修订号均未改变。

`tests/mcp-project-access.test.ts` 用旧版协作者对象复现项目被过滤，验证重新授权保留代次、已移除项目不可见、OAuth 用户不一致和管理员角色均不能绕过授权。`npm run test:opaque` 在列项目失败后用 Chromium 打开恢复链接，手动保存授权，再用同一 SDK 连接列项目、列会话、读取历史和文件。检查缺参数与无权限响应保留不同的结构化错误码。测试未使用用户的 ChatGPT 令牌。

## CW 的 MCP 项目工具和历史

本地 `npm run test:opaque` 使用真实 Worker、Chromium、MCP SDK、原生 Agent 和模拟 Codex，验证项目一次授权、跨项目拒绝和撤销后各工具拒绝访问、文件创建和显式覆盖、路径越界拒绝、原请求去重和冲突、沙箱参数，以及含中文和表情的长命令输出从 100 字符预览到完整记录的分页拼接。原生 `native-history-source` 验证缓存回收后的命令、文件变更和 MCP 调用记录重建。Vitest 覆盖 Unicode 边界和二进制读取。

Linux 本地另通过加密 Agent 端点和 Codex 0.177.3 实测 Python 3 执行。工作区写模式成功，重复请求只写一次，只读模式返回写入失败，CLI 凭证和缺少原请求身份的调用均被拒绝。未在 macOS 验证。

## CW 新建和退出会话

`npm run test:e2e` 等待空会话写入删除标记，再用原请求 ID 查询结束结果并确认回执。Agent 根据删除标记校验会话归属和凭证角色，已删除会话不能重新执行任务。

同一测试还按会话 ID 打开已结束的历史对话，单击“继续对话”，验证当前标签恢复输入且标签数量保持不变。

本地 `npm run test:opaque` 使用 Chromium、本地 Worker、原生 Agent 和模拟 Codex。延迟浏览器登录身份响应后，从已有对话连续两次打开新对话，验证无需点击欢迎页卡片即可输入。分别用标签 × 和“信息 → 结束会话”退出空会话，检查 Agent 目录的删除标记、侧栏条目数量和原对话可用性。

CW 的 Markdown 浏览器回归同时检查生产网页启动时的内容安全策略。Zod 在页面依赖加载前进入禁用 JIT 模式，以保留现有的 CSP。

## VS Code Web 安装与升级

`python3 tests/ide-setup.py` 用测试归档和模拟的用户服务验证 SHA-256 不匹配拒绝、首次安装、同版本重试、升级和启动失败恢复。原生 `native-endpoint` 用例核对管理权限及显式许可。另在本机 Chromium 中用模拟 Agent 状态验证了勾选许可、后台安装完成、项目打开链接和升级操作。

## VS Code Web 的 Durable Object 回程

本地 Linux workerd、原生 Agent 和私有 Unix socket 通过并发 HTTP 上传下载、取消下载、WebSocket 子协议、跨帧文本与二进制消息、Agent 断线、跨主机票据拒绝及重放拒绝测试。可通过 `npm run test:ide-relay` 复现。Access 回归用两个账号和两台逻辑主机，验证各自在同域路径下取得授权、互访 HTTP 和 WebSocket 被拒、票据只可兑换一次，以及一个账号退出时另一账号仍能访问。

另用本地签发的测试 Access JWT、Chromium 和真实 VS Code Web（微软提交 `661626d0e72f97806550790a98fb87116c9db825`）从 CW 同一主机名的 `/ide/<Agent ID>/` 打开临时工作区，通过浏览器修改并保存文件，在主机上核对了内容。第二个独立 Chromium 上下文以另一邮箱打开复制的启动链接和工作区链接，两次均返回 HTTP 403。公网 RTT 和线上 Access 登录需在部署后测量。

## Markdown 打印为 PDF

`npm run test:markdown` 使用 Chromium 检查从源码视图打印格式化正文、屏幕外的公式和图表完成渲染、无效图表回退到源码，以及侧栏使用的独立预览链接自动调用打印。测试生成的 A4 文件保存在 `.local/workbench-evidence/markdown-print.pdf`。本次输出共 6 页，提取 PDF 文本核对了文档末尾与 Mermaid 的最后一个节点。

2026-11-26 按用户要求跳过 GitHub Actions，从干净提交 `0efae30ed36401049d0f6326579d9927528df866` 本地构建 Worker 和网页，经 `scripts/deploy-cloud.py` 部署至 [生产主站](https://r.xlogic.cc)。Cloudflare 版本 ID 为 `e5cec498-5fe1-4bf7-a5a0-d5fbf6216144`。线上健康接口返回 `ok=true`、版本 `0.6.26`。部署脚本校验了公开资源字节，另行核对了线上 Mermaid 样式与脚本。网页入口 SHA256 为 `bdd43d8985d6ebf457a699f47157c88eb3f48bbb786404412c2ba09f0c7bf7e9`，Worker 模块 SHA256 为 `1c34c9532b2b1d48ac9ce34bb6029cf2e3d335d694d6f346a409ce60a2bf4936`。本次打印交互验证使用本地 Chromium，部署证据记录 `ciVerified=false`。

## CW 新建项目

`npm run test:ui:navigation` 使用 Chromium 和模拟 Agent 验证目录逐级进入和返回、按路径跳转、选用现有目录、普通访问身份创建项目、创建子目录后进入确认页，以及最终登记并更新列表。检查了 390px 手机侧栏中的向导布局。截图保存在 `.local/ui-stability/`。

`npm run test:projects:e2e` 使用本地 Worker、真实 Agent 和 Chromium 验证先创建远程目录、再单独登记项目。`native-projects` 验证拒绝非法目录名和重复创建，以及重启后可按原请求取得目录创建回执。网页构建、TypeScript、相关 ESLint 和协议一致性检查通过。

`native-endpoint` 使用加密连接验证普通主机访问可浏览目录、创建子目录和登记项目，改名与取消注册仍要求管理权限。也验证了无主机访问权限和跨主机请求被拒绝，创建类操作须携带原请求身份。网页导航回归使用只有主机访问权的模拟身份走完向导。

## 2026-11-17 0.6.25 统一版本部署验收

准确提交 `fd2213c694782e8af6dd41fa7371555e521789b0` 的六项必需 Actions 全部成功；最终网页 / Worker、四平台下载和本机 Agent 均来自同一 CI。线上健康版本 0.6.25、资源逐字节核对、全部公开归档重新下载 SHA256 校验通过；本机空闲安装及连接验证 120 秒通过。全体通知由用户在网页发送，其余主机安装状态未逐台验收。详见 [发布证据](RELEASE_0.6.25_2026-11-17.md)。

## 2026-11-17 Agent 更新版本说明与 0.6.25 本地发布准备

更新区域显示网页版本并说明 Agent 使用单独发布的下载版本；成功提示明确 Agent 目标版本。主机列表的版本是各主机实际运行版本，下载清单不随网页发布自动升级。TypeScript、改动文件 ESLint、网页构建和 diff 空白检查通过。更新了既有管理页浏览器断言；`tests/ui-stability.ts --legacy-layout` 在进入管理页前等待已移除的“功能菜单”按钮超时，未执行到更新通知断言，因此本次不宣称该浏览器回归通过。部署脚本相关测试、发布身份检查、TypeScript、改动文件 ESLint 和格式检查通过。0.6.25 最终发布改用 GitHub Actions 四平台制品，并显式发布下载；部署结果另记发布证据。

## 2026-11-17 CW 会话连接生命周期

修复与补充测试随后通过准确提交的全部六项 Actions 门禁，并以 `0.6.24` 部署生产 Worker / 网页；线上健康与资源字节核验通过，见 [发布证据](RELEASE_0.6.24_2026-11-17.md)。以下未部署说明对应发布前的本地诊断阶段。

首次发布 CI 的五项平台 / sanitizer 作业通过，完整回归在 `test:opaque` 的旧队列等待断言超时：已发布的轮内追加行为会自动消费成功队列项。端到端测试现改为验证成功追加仅一次、当前轮次继续运行，再通过模拟端明确拒绝追加保留队列项，继续覆盖去重、取消、立即执行及浏览器刷新恢复。修正后的 `npm run test:opaque`、TypeScript 与相关 ESLint 本地通过；发布仍须等待后续准确提交的完整 CI。

连接 effect 原先仅依赖会话 ID，目录或快照把同一会话从启动中更新为就绪时不会建立控制连接；会话结束通知也未取消旧重试。现在按就绪状态切换连接生命周期，收到结束事件立即停止重试，断线回调保留终态提示。

新增 `npx tsx tests/ui-stability.ts --session-lifecycle`，使用真实浏览器及加密模拟端验证启动中 → 就绪自动附着、结束后释放控制连接，以及 online / visibilitychange 不重新附着已结束会话。旧版对照复现附着次数仍为 0；修复后通过。导航状态注入改走主机订阅，以覆盖控制连接退休后的状态刷新，避免通过已结束的控制流注入后续状态。

验证通过：生命周期专项、`npm run test:ui:navigation`、多会话专项 `--multi-session`、交付 / 通知 / 工作区 / 刷新相关 Vitest 4 文件 49 项、TypeScript、网页构建及相关 ESLint。对照日志保存在忽略目录 `.local/session-lifecycle/`。本次未调用模型、未部署、未重启现有 Agent；尚未直接复现用户生产网络下“结束会话后再次连接”的完整耗时，不能据此断定该次延迟的唯一原因。

## 2026-11-15 CW 最新历史优先与自动轮换

浏览器 IndexedDB 历史在全局 / 单作用域字节或条数满额时自动回收重复分页、正文及旧归档，再按事件时间淘汰最老事件，批量留出约 10% 缓冲。回收与账本、事件、检查点同事务提交；分页 / 正文可选缓存及旧历史回填不能挤掉较新事件。恢复状态与未决命令不参与淘汰。真实浏览器缓存回归覆盖字节和条数轮换、跨会话新旧顺序、旧事件的新 revision、回填保护、重开检查点、账本逐项复算及草稿 / 原请求 / 订阅状态保留，继续运行原有多标签页配额、并发原请求与订阅恢复检查。全量 Vitest 42 文件 / 491 项、TypeScript、相关 ESLint、Prettier、网页构建及手机配额错误 UI 回归（两种注入故障）通过。浏览器实际站点配额错误及受保护状态占满预算仍保留原在线降级路径，不虚报持久化。

## 2026-11-14 CW 普通斜杠词语误识别

自动文件引用不再仅因包含斜杠就生成下载链接：无显式路径前缀的候选必须有文件扩展名。保留绝对路径、Windows 盘符、`file:///`、`./` / `../` 及显式 Markdown 链接。文件链接专项 12 项测试通过，覆盖“ping/pong的映射”、`ping/pong`、输入/输出、TCP/IP、and/or、正文与行内代码渲染、中文文件名、定位后缀、无扩展名的显式路径，以及既有路径隔离和下载行为。TypeScript、相关 ESLint、Prettier 和差异空白检查通过。本次尚未部署。

## 2026-11-14 CW Mermaid 连续更新性能

移除随源码变化重建代码块的 key；Mermaid 复用沙箱与引擎，保留旧图、防抖源码更新，串行渲染并合并等待中的请求，按请求 ID 忽略过期结果。渲染截止时间由 2 秒调整为 10 秒。浏览器回归验证连续 12 次源码更新显示最后一张图、源码及主题更新保持 iframe 身份，并覆盖尺寸、深浅主题、缩放、全屏、错误回退和无外部请求。同步修正旧测试中深色背景预期为当前纯黑主题。

验证：`npm run build:web`、`npm run typecheck`、相关文件 ESLint 与 `npm run test:markdown` 通过；构建和浏览器测试因沙箱阻止本地 IPC，在获得执行许可后运行。未测量生产网络下首次下载引擎的耗时，未部署。

## 2026-11-14 CW Context 剩余量

使用本机 Codex app-server schema 的 thread/tokenUsage/updated 通知及上游 TUI token_usage.rs 的 12k 基线百分比算法。单元测试覆盖 last / total 区分、未知窗口、越界、压缩回升与子线程隔离；原生队列集成测试注入主/子线程通知并校验快照和 Agent 重启后的保存值。浏览器回归覆盖输入区 50% 快照、刷新后 25% 用量及压缩回升 100%；桌面和 390px 手机截图保存在忽略目录 .local/ui-stability/cw-context-desktop.png 与 cw-context-mobile.png。未调用模型或部署服务。验证：Vitest 42 个文件 / 490 项、完整 UI 稳定性回归、原生队列集成（包含子线程事件未进入主历史及重启恢复）、native-core、TypeScript、网页构建、协议生成一致性、C++ 格式及相关文件 ESLint 通过。

## 2026-11-14 CW 轮内追加消息

本机 Codex 生成的 `TurnSteerParams` / `TurnSteerResponse` schema 确认 `turn/steer` 使用 threadId、expectedTurnId、input，返回 turnId。运行中的普通 CW 队列改用该接口；空闲仍通过 turn/start 开始新轮。未调用模型或部署线上服务。

`tests/native-prompt-queue.ts` 使用真实原生 Agent 与确定性 Codex peer，验证主轮次保持运行时顺序接收两条追加输入、重复回执不重复追加、activeTask / turnId 保持原身份、空闲自动开始、拒绝追加不清除运行状态、陈旧停止目标拒绝、待发取消与容量限制、停止失败、结果未知阻塞以及重启不重放。`npm run test:queue`、原生 CTest 16/16、TypeScript、C++ 格式、测试文件 ESLint 和 Prettier 均通过。专项测试显式确认结果回执以回收 delivery 窗口，并等待独立通知持久化后断言，避免将异步通知先后误判为队列丢失。

## 2026-11-14 子 Agent 通知与停止轮次隔离

本机 Agent 0.6.20 的只读历史确认：主线程与子线程的 turn/started 使用不同 threadId，子轮次 rootTurnId 指向主轮次，但子轮次 ID 被写入主会话状态。修复在处理通知时拒绝明确属于其他线程的事件；无 threadId 的既有通知保持兼容。未重启或替换本机运行服务。

`tests/native-prompt-queue.ts` 配合确定性 Codex peer，在主轮次运行中注入子线程开始、输出和完成通知，验证主轮次与任务身份保持一致、停止成功。修复前测试复现主 turnId 被 child-turn 覆盖。修复后 `npm run test:queue`、原生 CTest 16/16、C++ 格式检查与新增测试的 ESLint 通过。CTest 首次在沙箱内因 socket 权限失败，允许本地监听后全量重跑通过。

## 2026-11-13 CW 工具格式化与流式详情

检查本机 Codex `0.167.2` 生成的 app-server schema 后，补齐命令、文件、MCP／动态工具、网页搜索、子代理、图片、计划、推理、函数输出、等待、审查、上下文压缩和 Hook 活动；未知工具按字段回退，不再被内联类型过滤隐藏。此检查不启动模型，也不修改 Agent 协议或审批。

`tests/web-file-changes.test.tsx` 与 `tests/web-tool-presentation.test.tsx` 覆盖原生 item／params／完整事件包装、每个 JSON 前缀、残缺转义与 Unicode、嵌套上限及无原型对象、路径和 diff HTML 转义、统一 diff 计数、原始 JSON 命令输出、各工具渲染、未知工具、失败／拒绝／中断状态、当前正文复制、MCP／计划／推理增量合并，以及计划和引用段边界。

`npm run test:tools:web` 使用实际 `ConversationView`、隔离 Vite 入口、确定性分页与 Chromium，验证文件 diff／MCP／命令未读完即显示正文，收起分组后暂停、展开后续读，MCP 与推理通知更新，revision 从起点替换且保留文件展开状态，完成后不轮询，以及 390px 无页面横向溢出、键盘 Enter、深浅色截图和不自动请求外部媒体。入口已加入 CI regression；截图位于忽略目录 `.local/tool-presentation/`，可用 `COC_ARTIFACT_DIR` 覆盖。

完整 Vitest 41 个文件 / 485 项、TypeScript、ESLint / Prettier、网页构建、工具专项浏览器及完整 `npm run test:ui` 通过。后者保留原有流式差异、实时工具 revision、会话分屏、缓存额度、导航、审批等集成回归。本次不调用模型；未验证真实手机／Safari。随后按用户明确要求跳过 Actions，以网页专用模式发布主站并完成在线资源逐字节、健康接口及 Worker 保全核验；来源与限制见 [发布记录](CW_TOOL_STREAMING_DEPLOYMENT_20261113.md)。

## 2026-11-12 Relay 异步错误边界与失败连接清理（0.6.20）

`relay-order.test.ts` 新增升级读 alarm、写 alarm 和发送 welcome 失败三种注入，分别覆盖 Agent、CLI 管理和客户端通道：返回结构化错误并退休已接受连接。另验证握手错误通知再次发送失败仍清理连接，其他连接及后续握手正常。四项在修复前失败、修复后通过。`device-auth.test.ts` 覆盖八类 Host / Registry 转发拒绝，保留背压状态码、转换未知错误，并确认错误响应及阶段日志不泄露原始异常文本。

修复后的定向测试 2 个文件 / 82 项、完整 `npm test`（CTest 16/16、Vitest 39 个文件 / 452 项）、TypeScript 和改动文件 ESLint 通过；真实本地 Worker + 原生 Agent + Chromium 加密端到端通过。原生本机测试使用版本升级前已有构建；0.6.20 最终源码 `bfb6283` 的六项必需 CI 作业全部成功；四平台产物、Worker 与网页来自同一 CI，主站在线核验通过，见 [发布记录](RELEASE_0.6.20_2026-11-12.md)。生产分析只有分钟／对象指标与本机断连旁证，历史堆栈接口返回 403；本次修复可复现的代码缺口，不宣称已证明全部线上异常根因或修复 Cloudflare 内部错误。

0.6.19 最终源码 `969a26c` 的六项必需 CI 检查全部成功；云端在线校验通过。本机 Agent 因活跃会话等待空闲。详见 [发布记录](RELEASE_0.6.19_2026-11-12.md)。

## 2026-11-12 0.6.19 发布前端到端选择器修正

首次 [CI 43193231174](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/43193231174) 五项平台 / 内存检查成功，综合回归在缓存会话重载检查失败。复现发现按会话标题全页查找按钮会命中新加入的“关闭标签”按钮，误关会话；`tests/e2e.ts` 将两处重载后的选择限定在当前面板的会话列表。新增 `tests/ui-stability.ts --offline-session`，纳入默认 UI 套件：先确认完成消息落入 IndexedDB，再分别在线 / 阻断通道重载，选择缓存会话，验证消息、输入区及单标签保留。此外，重连去重断言只统计用户消息，避免将保留的输入草稿计为重复消息；原有单会话 E2E 在切换后显式关闭后台标签，标签保活与分屏继续由独立 UI 套件验证。选择器修正只涉及测试。继续本机 E2E 还发现实际标签初始化问题：新标签加载目录时清空了目标，重复恢复原操作会打开同一会话的多个标签并争用控制权。`SessionTabs` 在首次选中目标前保留会话预留，并同步登记新增标签以去重；新增 `--opening-session` 回归延迟身份读取，在初始化中再次打开同一会话，验证只有两个目标不同的标签且连接可用，纳入默认 UI 套件。

本机验证：浏览器 E2E（`tests/e2e.ts --skip-tui`）通过，覆盖授权、并发、缓存与网络恢复、外部会话和撤销；最终 Web 构建、TypeScript、相关 ESLint / Prettier，以及 `--opening-session`、`--offline-session`、`--multi-session` 三项 UI 检查通过。本机该轮未运行原生 TUI，发布仍须等待最终提交的完整 CI。

## 2026-11-12 0.6.19 CW 交付分配回收恢复

`tests/web-delivery.test.ts` 36 项通过，新增覆盖已完成通道分配丢失后的原 stream 重新申请、保留最近结果、忽略旧 exchange 的 reset、未发送 / 待确认命令和不连续结果禁止自动换分配、落盘失败回滚以及 HTTP 恢复错误。`native-retention` 新增 SQLite 压力下保护近期活动且尚未关闭的交付分配、60 秒闲置后仍可回收；`native-core` 验证关闭通道元数据仍可及时回收，两项均通过。原生构建、网页构建、TypeScript、改动文件 ESLint / Prettier 通过。首次沙箱原生回归因 socket 权限失败，已在沙箱外重跑，完整 CTest 16/16 通过。

只读核对本机线上会话及 Agent 诊断日志：受影响会话处于 ready、无运行任务，交付分配记录缺失，日志出现多次交付状态不匹配；未读取或修改请求正文、凭据及数据库。版本号同步为 0.6.19（npm 清单、锁文件与 CMake）；本次未运行 GitHub Actions 或更新线上 Agent / CW；浏览器端恢复行为通过单元测试验证，未对受影响浏览器执行端到端恢复。

## 2026-11-12 流式代码差异与同名 Tab

新增 `web-streaming-diff.test.ts`，逐字符截断 JSON 输入，验证原始 diff、完整或部分 `data.diff`、顶层 diff、换行 / 引号 / 反斜杠、Unicode 转义及代理对边界，不将无关嵌套 diff 或元数据当作差异。`web-session-tab-labels.test.ts` 覆盖忽略标题大小写、目录区分、同目录项目区分、目录缺失、关闭后去重和路径大小写。

新增 `tests/ui-stability.ts --diff-stream`：阻塞后续分块，在未完成时验证增删行已显示且无 JSON 包装；折叠外层分组暂停，重新展开自动续读；新 revision 首块到达前保留旧内容，之后替换，最终文本精确一致，每个偏移只读一次且完成后不轮询。`--tab-labels` 使用真实页面打开两个仅大小写不同的同名会话，验证目录显示、元数据刷新后同目录项目区分、关闭后恢复短标题。两项纳入默认 `npm run test:ui`。截图保存在忽略路径 `.local/ui-stability/diff-stream-prefix.png`、`diff-stream-complete.png`、`tab-duplicate-directories.png` 和 `tab-duplicate-projects.png`。

网页构建、TypeScript、完整 ESLint / Prettier、39 个 Vitest 文件 / 436 项测试及完整 `npm run test:ui` 均通过。使用模拟后端及 Chromium，不调用模型；真实手机 / Safari 未单独验证。本次发布按用户明确要求提交并跳过 Actions，部署来源和在线核对另记。

## 2026-11-12 CW 多会话布局与独立预览滚动

新增 `node node_modules/tsx/dist/cli.mjs tests/ui-stability.ts --multi-session`，并纳入默认 `npm run test:ui`：在两个项目中打开独立会话，验证草稿隔离、切换不重新附着、左右／上下双面板、输入区可见性与宽度、键盘调整分割比例、关闭标签以及手机布局。从空标签再次选择已打开会话复用已有控制器。会话测试使用模拟后端，不调用模型。

`npm run test:markdown` 增加桌面及手机长文滚动验证：正文存在有界滚动区域，可聚焦并用 Ctrl + End 到达文档末尾，下载工具栏仍在视口内。保留原有公式、表格、代码、Mermaid、全屏与 CSP 检查。预览布局只保留一处定义，避免 CSS 加载顺序导致 flex 被覆盖。

网页构建、TypeScript、完整 ESLint / Prettier、`npm test`（16 项 CTest、37 个 Vitest 文件 / 418 项测试）、完整 `npm run test:ui` 和 `npm run test:markdown` 均通过。关闭最后一个标签不恢复刚关闭的会话；错误提示限制在各自面板内，保留工具栏点击区域。截图保存在忽略目录 `.local/ui-stability/multi-session-horizontal.png`、`multi-session-vertical.png`、`multi-session-mobile.png` 及 `.local/workbench-evidence/preview-scroll-*.png`。本次未执行线上发布、真实模型调用或真实手机／Safari 验证；标签集合和分屏布局不跨页面刷新恢复。

2026-11-09 的 0.6.18 移除同项目单写连接及模型任务互斥。`native-endpoint` 覆盖同项目独立控制、待决票据、同 session 接管和关闭隔离；`test:runtime` 保持同项目两条轮次同时运行并验证停止其中一条不影响另一条；`test:e2e` 使用 3 / 5 个独立浏览器并发创建同项目 session，全部进入审批后分别处理，关闭其中一个后其余继续发送任务。项目 Terminal 互斥及全局资源预算保留。最终 CI 六项必需作业全部成功，37 个 Vitest 文件 / 411 项测试通过；已使用 CI 制品部署主站及本机 Agent / CLI。首次 CI 刷新失败的修复、发布来源和验证结果见 [0.6.18 发布记录](MULTI_SESSION_RELEASE_20261109.md)。

本文列出当前入口与验证边界；本次集成结果见文末。历史预览不代表当前提交或线上部署，准确来源见 [r2 历史发布记录](R2_DEPLOYMENT.md)。

## 2026-11-08 历史订阅失效与侧栏状态修复

新增 `tests/native-history-subscription.ts`，纳入 `npm run test:delivery`。使用真实原生 Agent、加密端点、模拟 Codex 及临时 SQLite，在任务运行时删除测试订阅行，分别验证定时重试与新事件发布的失效通知、同一逻辑流重新订阅、每路仅通知一次、任务及 turn 身份保留、控制命令继续工作，最后显式中断任务。修复前该用例复现 `history_retry_failure` 与全局关闭；修复后通过。故障注入仅修改测试数据库，不操作用户会话。

`npm run test:delivery` 的可靠交付、历史保留恢复及新增订阅失效回归全部通过。CTest 全部 16 项通过；补充直接响应与无 requestId 异步通知两种客户端恢复场景后，最终 Vitest 全部 37 个文件 / 409 项测试通过。原生 Agent / 组件与网页构建、TypeScript、完整 ESLint / Prettier、C++ 格式检查通过。

`npx tsx tests/ui-stability.ts --active-sessions` 通过：侧栏无状态圆点或可见状态文字，会话图标颜色区分状态，图标和会话行提供悬停说明，保留读屏标签；活动会话排序、跨项目选择、桌面及手机明暗主题继续通过。截图位于忽略路径 `.local/ui-stability/active-sidebar-mobile.png` 和 `active-sidebar-dark-mobile.png`。未在真实 iPhone / Safari 验证，未执行 GitHub Actions 或部署；本机运行中的 Agent 未替换。

后续已按用户明确要求提交、跳过 Actions 并部署本机 Agent / CLI 与主站 CW，稳定性及资源校验通过，见 [发布记录](HISTORY_SUBSCRIPTION_FIX_RELEASE_20261108.md)。

2026-11-08 归档 / 删除功能的完整本机复测见 [本机完整测试记录](LOCAL_ALL_TESTS_20261108.md)，包含真实模型、sanitizer、三个 Linux 发行版、跳过项及首次失败与重跑结果。

2026-11-08 欢迎页及左侧活动会话优先显示的本机检查、浏览器场景和截图见 [活动会话验证](ACTIVE_SESSIONS_20261108.md)。

## 基础检查

| 命令                                | 覆盖                                             |
| ----------------------------------- | ------------------------------------------------ |
| `npm run typecheck`                 | TypeScript 类型                                  |
| `npm run lint` / `npm run lint:cpp` | ESLint、Prettier 与 clang-format                 |
| `npm run protocol:check`            | schema 生成文件一致性                            |
| `npm test`                          | CTest 与 Vitest，不调用模型                      |
| `npm run build`                     | 原生/网页构建、类型检查与 Worker dry-run，不发布 |

## 集成与专项入口

先构建原生和网页，浏览器测试先安装 Playwright Chromium。集成测试使用原生 Agent / CLI、本地 Wrangler、SQLite 和模拟 Codex；与真实 Codex 的检查分开。

| 命令                                                      | 验证目标                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------- |
| `npm run test:opaque`                                     | 真实 Worker/Agent/Chromium 加密互通、权限、去重和业务不可见性 |
| `npm run test:e2e`                                        | 完整原生、Relay、浏览器会话、审批和文件流程                   |
| `npm run test:tls`                                        | 原生 TLS 与 Access 入口                                       |
| `npm run test:access:web`                                 | 浏览器 Access 与访客授权                                      |
| `npm run test:wake`                                       | 离线唤醒与 UI                                                 |
| `npm run test:ui` / `npm run test:cache`                  | 工作台交互、布局、缓存与恢复                                  |
| `npm run test:projects` / `npm run test:projects:e2e`     | 多项目、管理身份、目录边界与浏览器流程                        |
| `npm run test:delivery`                                   | 可靠传输、丢包重连、历史恢复与保留策略                        |
| `npm run test:operations` / `npm run test:operations:web` | 原请求持久化、去重、结果未知和恢复                            |
| `npm run test:configuration`                              | 远程配置替换、冲突与重启回执                                  |
| `npm run test:uploads:web`                                | 上传完整意图与恢复                                            |
| `npm run test:runtime`                                    | 进程、队列、审批、RPC 资源隔离                                |
| `npm run test:markdown`                                   | 公式、图表沙箱、流式解析、危险内容和手机视口                  |
| `npm run test:terminal`                                   | 原生 PTY、控制证明、输入去重与项目互斥                        |
| `npm run test:terminal:e2e`                               | Chromium → Worker → Agent → 隔离 PTY                          |
| `npm run test:backup`                                     | SQLite 一致备份、恢复与实例锁                                 |
| `npm run test:release`                                    | 发行来源和部署工具拒绝路径                                    |
| `npm run test:update`                                     | 当前自动更新、校验失败拒绝                                    |
| `npm run test:billing` / `npm run test:billing:web`       | 按需通讯、刷新与通知行为                                      |
| `npm run test:retry`                                      | Agent 固定 30 秒重试、初始化恢复与显式停止                    |

Worker 授权专项：`npx vitest run tests/relay-order.test.ts tests/device-auth.test.ts`。覆盖握手后的双向零授权查询、DO 重建、退休连接、授权变更、到期及持久失效事件重试。稳定数据转发不能依赖短时缓存命中；控制面授权仍需完整检查。

DO 清理与调度专项：`npx vitest run tests/relay-order.test.ts tests/expiry.test.ts tests/do-state.test.ts`。覆盖关闭通知发送失败时退休上行及全部关联客户端、关闭握手抛错仍完成清理、重复生命周期回调不重写未变化的 alarm、调度等待期间附件期限变化及到期队列清空后的 alarm 取消。断连故障和重复 alarm 用例在修改前失败、修改后通过；本地回归不代表已部署或已核对线上节费。

2026-11-07 DO 生命周期优化本地验证：安装 libsodium 开发依赖后，CMake 配置和完整原生构建通过；`npm test` 全部通过（15 项 CTest、36 个 Vitest 文件 / 398 项测试），包含真实 C++ / TypeScript 加密通道互通，CTest 没有跳过项。上述专项加 `tests/device-auth.test.ts` 共 4 个文件 / 79 项通过。TypeScript、受影响文件 ESLint / Prettier、网页构建与 Wrangler Worker dry-run 通过。完整测试日志为 `.local/coc-do-optimization-full-tests.log`，原生构建日志为 `.local/coc-do-optimization-native-build.log`；没有发布线上 Worker。

Agent 重试专项使用真实原生进程、Socket 与实际计时，不加速重试定时器。`test:retry` 覆盖连续 HTTP 401 / 403、协议不匹配、4001、非法配置、Codex 不可用、状态锁占用、配置修复和锁释放后的自动恢复，以及在重连 / 初始化等待中明确停止后不再尝试。`test:billing` 同时验证空闲零业务轮询、Pong 超时后固定延迟与连续连接失败后的恢复，并包含该重试专项。

Linux PTY 可单独运行 `ctest --test-dir build -R native-terminal --output-on-failure`。需要 Bash、bubblewrap、prlimit 和可用 namespace；工具存在但启动失败不能当作通过。原生测试入口与实际跳过项以 CTest 输出为准。

## 真实 Codex

- `npm run test:codex`：真实 app-server 协议，不调用模型。
- `npm run test:native`：真实原生 TUI，经过完整本地中继；需要 Linux、Python 3、Codex 及可用 workerd，旧宿主使用测试容器。
- `npm run test:task`、`npm run test:native -- --task`：提交真实模型任务，使用已配置的服务和项目环境。

## 当前格式与无邮箱记录测试

邮箱授权测试验证无邮箱网页凭据的显式认领、原凭据失效及不同邮箱不能重复认领；无邮箱会话连接后才进入当前邮箱列表；结构完整的未标记 SQLite 库可重开读取，绑定归属持久保存且邮箱相互隔离。

配置测试验证 `codexUseProxy` 被拒绝；自动更新单元测试验证废弃 `autoUpdate.intervalHours` 提示后忽略且保留有效选项，类型或平台错误禁用自动更新并继续。真实 Agent / CLI 配置回归分别验证带废弃字段的 Agent 完成连接及重启、无效更新选项的 CLI 启动 TUI 和管理连接，并校验诊断输出；历史 adapter 验证缺失或非 `paginated` 模式拒绝。存储测试覆盖 SQLite、项目目录、DO 到期标记及浏览器记账格式错误，验证不转换、不丢弃原状态。请求测试覆盖缺少 `operationInstance`、用稳定身份替代准入代次及 HTTP Terminal 字节操作的明确拒绝。

2026-11-05 自动更新配置容错本地验证：`npm test`（11 项 CTest、35 个 Vitest 文件 / 505 项断言）、`npm run test:configuration`、`npm run test:update`、`npm run lint`、`npm run lint:cpp`、`npm run typecheck` 通过。配套 CLI 安装辅助验证通过源码身份检查、原文件备份、权限保留及符号链接拒绝。CI 与实际部署结果另记部署文档。

诊断收集脚本使用独立临时目录验证配置与项目结构复制、凭据键及 URL 脱敏、缺失文件继续、损坏 JSON 拒绝和源文件不改写；真实 x0–x9 文件收集需由有权限的管理员执行，尚未代为运行。

启动修复及代理同步脚本基于已收集的十个用户结构，在独立临时目录验证预览不写入、六份空旧登记转换、项目及凭据保留、十用户代理同步、正常项目登记不变、备份内容一致，以及非空旧回执和过期源摘要拒绝。尚未对真实用户执行修复。

## 验证边界

测试使用独立配置和数据目录，不清理生产状态。截图、日志、测量与本机证据放在忽略的 `.local/`，可用 `COC_ARTIFACT_DIR` 指定浏览器证据目录。

确定性测试不能替代真实 Cloudflare Access 策略、跨网络长稳、平台账单、所有 Codex 版本兼容性或线上部署验证。逻辑预算不是 RSS、cgroup 或物理磁盘承诺。模型输出、真实文件变化和外部 Codex 来源需在对应环境单独验证。

CI 必须核对准确提交的 regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64 全部必要作业。运行中、已触发或仅部分通过不构成发布验证。部署后的运行身份与下载包身份分别核对，见 [发布操作](RELEASE.md)。

## 历史证据边界

初始不透明中继源码 `a61423f4f1cbd82b018dbcf3f29c1ac2acb43859` 的 [Actions 41764690561](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/41764690561) 六项必需作业成功，随后部署至独立 r2。原 master 授权复核修复 `a1fc79f3a80e74ee8310739bd4d69934ab48e331` 的 [Actions 41961015104](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/41961015104) 全部成功。它们均不代替本次准确提交门禁。

0.6.8–0.6.13 的多次 Web 预览包含局部测试和 `ciVerified=false` 发布；未将未运行的原生或完整 CI 计为通过。逐次 SHA、版本、摘要与线上验证范围见 [r2 历史发布记录](R2_DEPLOYMENT.md)，详细阶段流水可从 [固定源提交](https://github.com/hjxxlogic/codexovercloudflare/tree/f2de6f8ccea342575ce99b8c852f893f938285c3/docs) 复现。界面结构归入 [界面说明](CW_HAPPIER_UI_PLAN.md)，实际官方 Web 对照保留于 [实测记录](HAPPIER_WEB_COMPARISON_2026-11-05.md)。

## 2026-11-06 不透明中继集成验证

输入固定为 master `7c344413607becd70444341882951844a6e72dbd` 与源 `f2de6f8ccea342575ce99b8c852f893f938285c3`。合并提交 `0de34e4` 保留双方父提交，后续修正继续在 `integrate/opaque-relay`；源码版本统一为 0.6.14。生产站、下载、现有 Agent 和 tag 未发布；后续授权的 r2 本地预览见下文。

| 本机检查             | 实际结果                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 依赖、构建与静态检查 | npm ci、完整 npm run build（原生 / Web / Worker dry-run）、typecheck、lint、lint:cpp、protocol generate/check 通过                                                              |
| 基础与 sanitizer     | 15 项 CTest、36 个 Vitest 文件 / 390 项测试通过；独立 ASan/UBSan 构建的 15 项 CTest 通过                                                                                        |
| 加密、队列与历史     | test:opaque、test:queue、delivery / retention、operations、configuration、projects、runtime 通过；真实加密通道与浏览器覆盖队列去重、取消、立即执行、刷新恢复和观察历史          |
| 认证及资源           | TLS / Access、browser-access / guest-access、真实计时 billing、billing:web、wake 通过                                                                                           |
| Web 与真实协议       | 默认 test:ui 和 navigation、新增恢复行为、markdown/cache、projects:e2e、operations:web、uploads:web、native Terminal、native-login、真实 Codex 无模型初始化与 native smoke 通过 |
| 工具                 | release / update / backup、agent-deploy 19 项、cloud-deploy、deploy-web、Access 工具 4 项、CI 输出工具通过；均为隔离测试，没有执行生产 apply                                    |
| 完整 PTY E2E         | 默认完整入口通过原生协议 / CLI、TUI 恢复、3 / 5 浏览器交接、真实隔离 PTY、历史 / 审批、文件断点与手机关闭、双主机及撤权；未使用 --skip-tui                                      |

`test:ui` 默认联合当前导航和行为回归：快照超时恢复、400/500 不清登录或草稿、语言持久化、模型选择、未知提交结果、0/1/3/10 审批和丢回包后不重复发送。`--navigation` 只运行导航，`--behavior` 可单独复现行为；`--legacy-layout` 保留旧布局供历史复现。队列 UI 由真实加密 `test:opaque` 验证。当前桌面与手机截图见 [界面说明](CW_HAPPIER_UI_PLAN.md)。

旧数据库演练使用准确旧提交 `666d1af` 编译其原 Store / Projects，创建含会话、队列、历史、回执与项目登记的 SQLite 0/1。新 Store / Agent 使用原配置、凭据和 dataDir 连续启动两次；旧项目登记逐字节不变，旧程序拒绝升级后的版本 2。SQLite backup API 验证包含已提交 WAL；备份写入失败保留旧版本并可重试，子进程文件大小限制分别模拟备份写入不足、备份已完成后的迁移 WAL 写入失败；两次失败后均可由旧程序验证原记录及旧版本，再由新 Agent 成功重试。入口为 `python3 tests/legacy-upgrade.py --legacy-source <隔离旧源码> --agent build/coc-agent`，CI 固定 checkout 旧提交；版本探测使用隔离模拟程序，不依赖系统安装 Codex。

自动更新补充演练 `COC_LEGACY_FIXTURE=.local/legacy-source/build/coc-legacy-upgrade python3 tests/native-update.py --automatic --busy` 通过：公开 Agent 的空闲更新保留旧配置、项目与账本；组件 Agent 注入内部控制，验证已准备的更新等待活动会话结束后才安装。模拟候选 ELF 只记录重启，不冒充实际新版业务运行；实际 CI Agent 包另作隔离启动验收。CI 固定运行完整自动 / 忙时组合。

DO fixture 覆盖多页事务备份、批次提交后中断与重启、同实例重试、重复迁移、wakeUntil 持久化、活动旧 lease / 待决控制预留 / 未完成权限操作 / 未知未来版本失败关闭。Registry 身份授权保留原结构。发布时仍需确认线上未决状态、导出快照及验证实际对象；已授权的真实用户 SQLite 副本离线演练见下文；仍没有生产 DO 副本或在线迁移证据。

中间失败如实保留：`0de34e4` 的 [Actions 42151853443](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/42151853443) 因格式及 sanitizer CONFIG_BUSY 失败；锁处理中补齐 EINTR 重试与显式解锁后，`0ecf0b4` 的 [Actions 42154302199](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/42154302199) 五个平台 / sanitizer 作业全部成功，regression 在加密浏览器的尺寸切换导航竞态失败。后者已修正并由本机 test:opaque 重跑通过。`15a705d` 与 `0d71c41` 的 regression 暴露升级演练依赖 CI 未安装的 Codex，现已改为隔离版本探测并在本机重跑通过。`adfd2ed` 的 sanitizer 日志显示 CTest 零失败（14 项通过，native-terminal 因该作业未提供隔离工具而跳过；真实 PTY 在 regression 和本机独立验证），但依赖安装耗时约 11 分钟导致作业超过 20 分钟总时限而被取消；将作业时限调为 45 分钟，保留全部检查及断言，取消仍不计为通过。中间提交和运行中作业均不作为最终门禁。

`a57a160` 的完整本机 PTY E2E 通过，CI 五项平台 / sanitizer 成功，但综合回归在三浏览器的只读就绪等待失败。现场截图与角色记录显示一写两读均已建立；旧测试按全页文本匹配，与隐藏的上下文头部重复文本发生严格定位竞态。就绪判断现限定实际只读提示区域，保留启用发送、一写多读、审批、刷新、交接及关闭断言。本机后续重跑通过 3 / 5 浏览器交接，并暴露聊天重连提示遮挡手机文件面板关闭按钮；将连接提示置于手机工作面板下方，保留全屏层级及实际点击关闭断言。进一步的清理前快照确认角色建立正确，但输入框在只读切换时移除，单次 inputValue / isEnabled 的默认等待可耗尽整个 30 秒屏障；将单次定位限制为 1 秒，在原总期限内重试。失败截图和文本在任何会话清理前统一保存，避免清理改变现场；导航断线注入前后均确认发送已启用，即真实控制握手完成。

最新完整 E2E 的五浏览器交接进一步发现旧草稿与新输入混合：本机记录未恢复完即开放输入并启动控制握手。现先恢复草稿 / 模型 / pending，再开放输入与握手；UI 行为回归使用真实 IndexedDB 读取完成回调的人工屏障，验证暂停时输入禁用且未 attach，释放后原草稿完整、可输入及可发送。修复后的默认完整 E2E（启用真实 PTY、未使用 --skip-tui）、默认完整 UI、typecheck 和 lint 本机重跑全部通过；功能源码 `d4a3f4e` 的 [Actions 42171580611](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/42171580611) 六项必需作业全部成功。后续数据库验证工具 / 文档提交单独运行 CI，不以先前结果替代。

本机矩阵与重跑日志保存在忽略的 `.local/opaque-merge/`，截图原件位于 `.local/ui-stability/`、`.local/screenshots/`；不提交配置、数据库或凭据。功能源码的六项作业、GitHub artifact 摘要和真实 CI musl Agent 的隔离旧库启动结果见 [制品证据](assets/opaque-integration/ci-artifacts.json)。最终归档提交与合入 master 仍需其自身 CI。未执行生产变更、真实线上迁移、外网长稳或真实用户业务模型任务。一次本机补充更新演练因旧 fixture 主机身份不匹配而意外触发启动修复模型；该子进程只检查临时状态和公开下载索引后随演练结束，未部署，已修正身份并在测试内部固定禁用启动修复，后续重跑通过。

## 2026-11-06 r2 本地预览与真实数据库副本

在线连接副本进一步要求保留旧会话的主机前缀：新增 owner 专属 `hostRestore`，只创建缺失主机并签发新凭据，拒绝覆盖既有身份。设备授权专项 43 项通过，包含新凭据鉴权、冲突 / 非法 ID 拒绝、匿名入口拒绝与原路由回归；typecheck / lint 通过。`scripts/prepare-r2-database.py` 使用独立配置、数据库和项目登记，固定 r2 目标，不复制原控制端口或凭据。

用户授权在 Actions 后台继续时发布 r2 本地构建；干净源码 `fd53702`、`ciVerified=false`。部署健康和公开资源字节核对，以及 r2 的真实 Cloudflare / 临时原生 Agent / Chromium 加密验收通过，含任务、去重、历史、文件、控制接管和管理 UI。生产 Worker / DO、路由、Access 及两既有 Agent 保持原样，测试凭据清理通过。详见 [r2 发布记录](R2_DEPLOYMENT.md)。

`tests/user-database-upgrade.py` 对经在线备份 API 复制的约 167 MiB 真实用户版本 0 数据库验证通过：47 张原表、129 个会话、17,436 条事件、42,128 条历史全部原行摘要一致；真实 Store 连续打开两次后版本为 2，升级前备份完整且输入快照不变。辅助程序只打开 Store，没有 Agent / Codex / 中继连接或原会话重启；原数据库与服务不替换，副本和完整逐表摘要仅留私有忽略目录。该结果不代表原会话进程恢复或生产在线迁移。用户确认 Agent 可以重新登录，只要求数据库可迁移；未复制生产 DO 或旧凭据。

真实数据库副本在线补充：保留原主机 ID、r2 新签 Agent 凭据后，真实加密接口两页返回全部 129 个旧会话，三份历史序号和元数据与快照一致；Chromium 打开原关闭会话的历史、刷新和手机显示通过，无页面异常。没有发送任务、创建会话、接管控制或复制生产 DO；临时浏览器授权撤销，独立副本 Agent 保持连接供查看。原数据库及两现有 Agent 未替换，私有截图 / 原文不提交。[无正文证据](assets/opaque-integration/r2-real-database.json)及来源见 [r2 记录](R2_DEPLOYMENT.md)。

## 2026-11-06 主站生产验收

主站本地云端 / Agent 9c546cc 与已完成 CI 4a9d441 的四个平台下载已部署；Actions 42178474355 六项必需作业全部成功，原生构建输入一致，GH-Proxy 下载和线上包摘要核对通过，Worker 执行模块保留。真实 SQLite 0→2 与 DO 迁移完成：130 个原会话、43,000 个历史标识、191 条请求账本保留；三组历史及桌面 / 刷新 / 手机显示通过。当前本机 CTest 15 项、Vitest 393 项、部署回归 19 + 18 + 5 项，以及新增回退保护 2 项、构建输入一致性 2 项通过。身份、完整摘要和验收边界见 [主站部署记录](PRODUCTION_OPAQUE_DEPLOYMENT.md)。

## 2026-11-06 CW 左栏入口调整

本地 `build:web`、`test:ui:navigation` 通过：普通 CW 用户隐藏管理员入口；已登录管理员的切换按钮位于设置右侧，设置页无重复入口；桌面和手机切换可用，手机切换后关闭抽屉；会话列表无附加继续按钮，正文只读续接、历史恢复及草稿保留回归通过，无页面错误。网页单独发布新增生产 / r2 目标匹配与拒绝跨目标回归，`tests/deploy-web.py` 6 项及 Cloud 部署 18 项通过。界面截图：[桌面](assets/cw-sidebar-20261106/desktop.png)、[手机](assets/cw-sidebar-20261106/mobile.png)。

该网页已部署主站，版本 ID `8e893754-4b08-430e-8a34-a08b4170bb67`，线上静态资源字节与构建一致，保留 Worker 模块摘要并通过发布后核对。线上资源配合模拟身份响应的桌面 / 手机浏览器检查通过；具体范围见 [网页部署证据](assets/cw-sidebar-20261106/deployment.json)。

## 2026-11-07 发布回归入口修正

`847fbc5` 的 [Actions 42340184545](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/42340184545) 五项原生平台 / sanitizer 作业成功，regression 在刷新后发送按钮等待超时，未发布。继续本机验证发现先前左栏调整后，多个浏览器用例仍从设置寻找已移除的管理员入口。首次管理员认证改为实际授权链接入口；已认证邮箱管理员仍通过左栏切换。保留所有者登录、权限、九个管理面板、双主题、桌面 / 手机及空闲请求断言，不绕过认证或减少门禁。加密浏览器在发送失败时输出现场状态，便于区分草稿、控制握手和待确认请求；不将偶发通过当成已解释原失败。

完整 E2E 还发现外部会话恢复用例仍寻找已移除的列表附加“继续对话”按钮。现先选择会话行，历史会话通过正文的续接操作恢复；保留外部队列、只读同步和原客户端审批断言。更新后的加密端到端、默认完整 UI、网页空闲用量、邮箱 / guest 授权本机通过；完整 E2E 的后续重跑结果单独记录。

计费回归耗时基线取自首次 CI 日志：regression 到失败共 1,610 秒，其中 `test:billing` 为 514 秒（31.9%）；空闲 / 心跳 / 恢复约 330 秒、延迟读取约 32 秒、失败重试约 152 秒。三组临时状态完全隔离，改为并行执行且等待全部退出，任一失败使组合命令失败；保留真实生产时钟和全部断言。预计节省约 184 秒，占该轮已运行总时间 11.4%；这不是完整成功流水线的占比，也不代表删除超时验证。实际并行耗时另行记录。

本机并行实测通过：读取 31.8 秒、重试 151.3 秒、空闲 / 心跳恢复 330.3 秒，组合约 5 分 30 秒；相对该 CI 串行 514.2 秒减少约 184 秒（35.8%），占首轮已运行 1,610 秒的 11.4%。正常退出与单组失败的组合门禁单元测试 2 项通过，lint / typecheck 通过。生产重连与心跳时限未修改。日志位于 `.local/release-0.6.15-billing-parallel.log`。

Cloud 发布工具补充 `--gh-proxy`，沿用下载发布工具的公开 Actions 代理路径，只代理制品字节，不代理鉴权 API、签名地址或生产请求。回归覆盖直连 / 代理资源身份一致及私有 / 未确认仓库在下载前拒绝，完整制品摘要、来源和全部 CI 门禁保持必需。

公开制品下载提速还沿用下载发布工具的四线程方式；缓存命中逐包复核，下载后立刻验证 GitHub 摘要，所有下载完成才组装清单。并行线程写入不同归档，CI 门禁、来源和发布前后核验不变。

## 2026-11-07 0.6.15 发布完成

准确源码 `54e210c` 的 [Actions 42343337541](https://github.com/hjxxlogic/codexovercloudflare/actions/runs/42343337541) 六项必需作业全部成功，regression 为 34 分 34 秒。主站 Worker / 网页与四平台下载已发布，版本 ID `58c24e00-9db1-4b3d-a274-2f51800d254d`。线上 0.6.15 健康、未授权 HTTP / WebSocket 拒绝、静态资源逐字节及五个归档摘要核验通过；没有安装或重启已有 Agent。后续测试提速和下载工具改动独立于已验证制品来源，实际范围、完整摘要与限制见 [发布记录](RELEASE_0.6.15_2026-11-07.md)。

## 原生代理 DNS 修复（2026-11-07）

原生代理回归使用 `relay.invalid`，本地代理直接终止隧道，验证目标无需本机 DNS 即可完成 HTTP / SOCKS5、无认证 / 用户密码认证、HTTP / WebSocket 的 16 种 IP / 域名组合；带认证的 WebSocket 路径同时验证本地 TUI 桥接及可靠传输。检查 CONNECT / SOCKS5 请求保留目标域名、应用 Host 保留原目标、代理认证不泄漏到目标，并保留拒绝 / 超时及本机地址绕过检查。

`npm run test:tls` 增加 `relay.invalid` 的 HTTPS / WSS 用例，使用临时 CA，覆盖可信证书成功、未知 CA 拒绝和主机名不匹配拒绝；同时检查 localhost 绕过及公网 IP 隧道。此验证使用本地测试服务，不代表故障电脑已升级或已完成注册。

本次本地验证通过：`cmake --build build -j 2`；`npm test`（15 项 CTest、37 个 Vitest 文件 / 400 项测试）；`npm run test:tls`（9 组 HTTPS / WSS 场景与 Access 回归）；`npm run typecheck`、`npm run lint:cpp`，以及修改的 TypeScript 文件 ESLint、该文件与用户手册 Prettier 和 `git diff --check`。TLS 专项因沙箱禁止监听本机 socket，在获准的沙箱外执行。尚未运行对应源码提交的 GitHub Actions、构建发布制品或部署到故障电脑。

下载单独发布脚本增加显式本地 Linux 构建入口；回归检查不访问 Actions、复用原 Worker / 网页、记录 CI 未验证并拒绝脏源码。发布包将使用 0.6.16，Windows 按用户要求保留原下载。

0.6.16 Linux 已按用户要求跳过 Actions 构建并发布，musl 专项、宿主 PTY 补测及线上归档校验通过；Windows 保持 0.6.15。源码、检查范围、摘要与限制见 [发布记录](RELEASE_0.6.16.md)。

## 2026-11-08 CW 本地缓存背压修复

`npm run test:cache` 使用真实 Chromium IndexedDB 事务，在缩小的全局 / 单作用域预算下填满不可回收记录，验证草稿、待确认输入、浏览位置与订阅状态仍可使用恢复预留，普通历史不能侵占预留；原有两页签原子记账、检查点回滚及命令保留回归同时通过。

构建网页后执行 `node node_modules/tsx/dist/cli.mjs tests/ui-stability.ts --cache-quota`，在 390 × 844 手机视口注入订阅分配检查点的 `QuotaExceededError` 事务中止，验证历史连接保持、在线分页及新消息渲染继续、输入可用。截图保存在忽略路径 `.local/ui-stability/cache-quota-mobile.png`。订阅、历史同步及命令交付 53 项单元测试和 TypeScript 检查通过；错误分类仍区分配额不足与订阅证明损坏，不确认未持久化内容。

完整 `npm test` 通过（15 项 CTest、37 个 Vitest 文件 / 403 项测试）；默认 `npm run test:ui` 的导航、既有行为与新增配额故障用例全部通过。网页构建、修改代码的 ESLint / Prettier、`git diff --check` 通过。新增配额 UI 用例也纳入默认 UI 测试入口。

这是本机 Chromium 的配额故障模拟，未在真实 iPhone / Safari 上验证，未提交或发布网页，也未变更 Agent 或远程任务。

后续已按用户明确要求跳过 Actions，以提交 `8fc8289` 本地构建发布主站网页；线上静态资源和 Worker 保留摘要核对通过，见 [缓存背压修复发布记录](BROWSER_CACHE_FIX_20261108.md)。

## 2026-11-08 会话归档与永久删除

新增 `npm run test:threads`（构建后运行），覆盖 CTest 的计划、分页目录、父子级联/独立 fork、项目边界、运行/未决状态、缺失接口、响应丢失、Agent 重启只读恢复、归档部分成功、SQLite 清理失败回滚；真实 Agent 的加密端点检查确认要求、角色/项目隔离、原请求回执、防重复执行和删除后拒绝续接。网页检查在 390 × 844 视口验证归档列表、取消归档、删除确认/取消、刷新不复现；截图位于忽略路径 `.local/ui-stability/threads-archived-mobile.png`、`threads-deleted-mobile.png`。

`npm run test:cache` 通过真实 Chromium IndexedDB 验证草稿/历史订阅/已确认原请求清理、未确认恢复证据保留、其他会话隔离和旧标签页写入拒绝；清理历史不会移除删除屏障。`npm test` 通过 16 项 CTest 与 37 个 Vitest 文件 / 404 项测试。`npm run test:threads:codex` 在独立临时 CODEX_HOME 用真实 Codex 0.166.0 验证归档移动 JSONL、恢复路径、永久删除文件和目录项，项目标记文件保留，并核对混合模型提供商目录；没有模型调用，也没有使用用户会话。

类型检查、协议生成一致性、原生/网页构建、格式检查和完整 `npm run test:ui` 均通过。未在真实 iPhone / Safari 验证，未执行 GitHub Actions 或生产部署。独立 Codex 客户端不受 CoC 锁控制，离线设备与备份不自动擦除；未知变更计划保留并占用有界容量。

后续功能源码 `91d3093` 的六项 Actions 门禁全部成功，CI 制品专项复测通过；主站网页 / Worker 和四平台 0.6.17 下载已发布并核对，Agent 按用户选择等待会话结束后更新，见 [会话管理发布记录](SESSION_MANAGEMENT_RELEASE_20261108.md)。

## 2026-11-09 CW 运行中缓存告警

`npm run test:cache` 通过真实 Chromium IndexedDB 回归，包括同一轮连续收到 650 条不同事件时全部落盘、检查点为 650，以及原有配额、事务原子性、跨标签页隔离和清理保留测试。`tests/ui-stability.ts --cache-quota` 分别注入打开会话时订阅检查点配额失败和对话进行中事件写入配额失败；验证明确满额提示、停止后续历史写入、继续在线刷新和显示事件、保持连接及任务发送。截图位于忽略路径 `.local/ui-stability/cache-quota-subscription-mobile.png` 与 `cache-quota-events-mobile.png`。

完整 `npm test` 通过（16 项 CTest、37 个 Vitest 文件 / 412 项测试）；类型检查、修改代码 ESLint / Prettier 与网页构建通过。未在真实 Safari 或用户浏览器上复现；实际故障原因由新的分类提示和具体存储错误进一步辨认。按用户要求跳过 GitHub Actions，主站网页已发布并完成线上资源核对，见 [发布记录](CW_HISTORY_CACHE_RUNTIME_FIX_20261109.md)。

## 2026-11-10：邮箱自助授权本地验证

新增平台管理员开关、SETTINGS KV 持久化、浏览器邮箱配对及按批准者确定 Agent 管理邮箱；旧主机不追溯绑定。37 个 Vitest 文件 / 418 项测试通过，其中 Access / 设备授权专项共 83 项。新增测试验证默认关闭、普通用户修改被拒、KV 重建恢复、无 KV / 无邮箱验证拒绝开启、伪造请求体邮箱与无邮箱 Service Token 被拒、终端码、原进程重复领取同一结果、跨邮箱 CLI 拒绝、申请到期 / 拒绝 / 主机撤销、管理员批准邮箱及本地配置不可覆盖。

TypeScript、变更文件 ESLint、网页生产构建和 Worker dry-run 通过，绑定包含 SETTINGS KV；20 项 cloud-deploy 测试通过，覆盖 r2 与生产 KV 隔离及仅更新 r2 网页时保留其原 namespace。真实 Chromium 的 `tests/browser-access.ts` 通过，覆盖管理员开关保存、首次配置引导、输入终端码配对、刷新后隐藏引导，同时保留邮箱恢复、管理员登录、中英登出与访客前缀回归。截图 `.local/browser-access/email-self-service-admin.png` 与 `email-self-service-setup.png` 保存在忽略目录；界面数据为合成身份。

以上为当前工作区的本地验证，未执行 Actions、发布 Worker、创建线上 KV 或开启线上自助授权；不代表 r2 已更新。r2 目前的原生下载仍需独立 Access 配置文件，公开测试发布时须同时准备可用的入口配置与用户下载说明。没有调用模型、修改生产授权或重启现有 Agent。

### 同日 r2 实际部署

用户随后明确要求跳过 Actions 直接部署。`a41a0a8` 已通过本地构建发布至 `r2.xlogic.cc`，独立 KV、健康、静态资源字节及权限拒绝检查通过，自助授权保持关闭；原生下载复用已验证的 0.6.18 快照。发布前旧 r2 Worker 已不存在，本轮新建独立授权存储，未恢复删除前的授权；主站及本机 Agent 保持。部署脚本的本地快照恢复新增专项通过，cloud-deploy 共 21 项。详见 [r2 发布记录](R2_DEPLOYMENT.md#2026-11-10邮箱自助授权与独立测试站恢复)，本次 `ciVerified=false`。

## 2026-11-10 网页 Zod CSP 告警

原始源码构建得到用户报告的同名资源 `index-BHq4trrn.js`。在 Bookworm 测试容器的真实 Chromium 中，新增 `securitypolicyviolation` 监听捕获到该文件第 2 行的 `blockedURI=eval`，回归按预期失败；Zod 捕获探测异常后，页面仍能通过加密端点夹具读取文档，说明该告警本身不等于会话握手失败。

网页入口先执行独立的 Zod `jitless` 配置模块，随后创建业务 schema。重新构建后，同一 `npm run test:markdown` 通过：启动及后续桌面 / 手机、公式与图表交互均无根页面 eval CSP 违规，加密端点读取正常。没有放宽 Worker CSP。类型检查、修改代码 ESLint / Prettier、`git diff --check` 与缓存预算 / 历史订阅 / 网页 API 的 39 项单元测试通过。

本次为本地验证，未执行完整原生测试、GitHub Actions 或生产部署；尚未在用户浏览器中确认关闭代理后的 WebSocket 失败原因。Cloudflare beacon 被 CSP 拦截与历史缓存预算满额分别处理，未修改统计配置或删除用户缓存、草稿、未确认任务。

## 2026-11-10 网页慢网络握手等待

按用户要求，将网页通道加密握手、会话控制握手从 15 秒延长至 30 秒，将通道业务请求从排队起算的总等待从 30 秒延长至 45 秒。网页构建、类型检查、修改代码 ESLint / Prettier、`git diff --check`、网页 API 与恢复调度的 17 项单元测试通过；重新构建后的 `npm run test:markdown` 通过真实 Chromium 的加密通道与页面交互回归。

这些检查验证正常连接未回归，没有模拟 15–30 秒网络延迟，不能据此确认用户直连链路已恢复稳定。本次未部署，线上网页仍须发布后才使用新时限。

## 2026-11-10：合并 GitHub 网页连接修复

将 GitHub `5f08ebe` 的慢网络握手与 Zod CSP 修复合入邮箱自助授权分支；保留双方更新日志、开发与用户说明及独立测试记录。网页入口首先导入 `zod-config.ts`，随后导入邮箱自助授权组件，确保 schema 创建之前启用无 JIT 配置；保留通道 / 控制握手 30 秒与业务请求总等待 45 秒。

合并工作区的 TypeScript、完整 lint、网页生产构建、37 个 Vitest 文件 / 418 项测试及 `git diff --check` 全部通过。真实 Chromium 的 `test:markdown` 验证加密端点读取、桌面 / 手机交互和无 eval CSP 违规；`tests/browser-access.ts` 验证邮箱恢复、管理员开关、首次配置引导、配对完成、双语登出和访客前缀。原始日志保存在忽略目录 `.local/github-merge-20261110/`。本轮未模拟额外慢网络或修改线上部署，线上版本仍以部署记录为准。

## VS Code Web 本地验证

16 项 CTest 和 493 项 Vitest 通过。新增回归覆盖所有者与其他已配对用户、共享 Access 身份、跨 Agent 与票据重放、CW 登出后的 HTTP 拒绝，以及已建立 WebSocket 的双向转发与撤权关闭。Chromium 工作台回归覆盖点击「打开 VS Code」、新窗口的主机和项目路径，以及原对话草稿保留。另用 ubuntu 已安装的 Remote-SSH CLI（提交 661626d0e72f97806550790a98fb87116c9db825）和微软同提交 Web 组件，通过临时 Unix socket 打开真实工作台、编辑文件并核对保存后的磁盘内容。两项验证分别覆盖 CW 入口和编辑器，真实 Tunnel 与跨系统账号访问仍需在部署环境验收，步骤见 [VS Code Web](VSCODE_WEB.md)。

## Worker MCP 协作回归

`tests/opaque-e2e.ts` 使用本地 workerd、未修改的 0.6.27 Agent、模拟 Codex、MCP SDK 和 Chromium 覆盖发现、注册、同意、PKCE、刷新令牌，以及共享写入、关闭网页后的操作和返回网页审批。测试还覆盖重复提交、独立的新建权限、会话例外、降权与撤销。

2026-11-28 发布 Worker / Web 0.6.28 至 `r.xlogic.cc`。源码提交 `cafc3331f723f663760fdc6d27b9de3540858619`，Worker 部署版本 `391c8460-c7c8-49f4-b6ad-7b2b5fa8fcd3`，模块摘要 `sha256:d6f32df8e13f3c4e390cdbfb01cc6f0232aa7ba08bc2b362816b92555ef96b07`。按要求从本地构建，跳过 GitHub Actions。发布脚本核对线上健康状态、网页与下载清单，保留原生下载包。

生产匿名探测得到带资源元数据的 401、正确的 OAuth 发现文档和受 Access 保护的授权页。真实 Codex CLI 完成生产动态注册并生成该站点的 S256 授权链接。完整同意、令牌交换及会话写入在隔离端到端测试完成。没有使用 ChatGPT 托管账号进行生产授权。

### 0.6.29 访问时授权

MCP SDK、Chromium、workerd 和原版 0.6.27 Agent 的端到端回归覆盖预授权和无预设权限连接、同一请求的确认链接去重、通过 CW 临时允许项目目录、永久允许读取一个会话、拒绝该会话的写入以及撤销单项权限。独立时钟测试覆盖 15 分钟到期、过期链接、授权代次隔离与永久允许。

2026-11-28 在 `r.xlogic.cc` 发布 0.6.29。功能提交 `6fd6f882b840996ecf7df8aac92f93e519a60d13`，Worker 版本 `b5e6e73d-7d70-423c-b3e9-7a20e41b6709`，模块摘要 `sha256:84fab9f6aa51d3f455ae51d65a566eac759a6cde2800c99a563c623556eb223d`。按要求跳过 GitHub Actions，从本地构建 Worker 和网页。线上健康检查、静态资源比对、MCP 认证挑战和 OAuth 发现通过。496 项 Vitest 以及本地浏览器端到端流程通过。

### 0.6.30 CW 输入框回归

普通与共享会话共用原 CW 输入组件。Chromium 端到端测试验证了共享会话模型列表与选取、自动批准开关、桌面发送和换行、390 像素触屏视口的回车换行和发送按钮可见性。测试通过真实 Worker 协议连接未修改的 0.6.27 Agent，使用模拟 Codex 完成人和 MCP 在同一会话中的发言及审批。

2026-11-28 已将 0.6.30 部署到 `r.xlogic.cc`，源码提交 `0310cc110d0548afc993c27de3bfc2929e145f9c`，Worker 版本 `570a017c-d44a-4365-ba22-5bb78cf74c7c`，模块摘要 `sha256:a6b25f28fa24e20b3b835b89ba239726fbc3c1d9cfd6a7bd55fb1936897a5907`。按要求使用本地构建跳过 GitHub Actions。已核对生产健康状态及静态资源，496 项 Vitest 通过。

### 0.6.31 CW 共享会话回归

`tests/helpers/mcp-collaboration.ts` 使用 Chromium、MCP SDK 和原版 0.6.27 Agent，构造超过首屏和单页容量的对话。测试核对分页后首条消息的位置、协作者发言后的阅读位置及「返回最新内容」后新回复的实际可见性。共享队列和审批通过 CW 原有面板操作。

普通 CW 导航回归还检出了 MCP 侧栏收到非列表响应时会导致整个页面报错的问题。已在 MCP 列表读取处校验响应，普通会话的桌面及手机导航测试通过。

2026-11-28 将源码提交 `e60cf65792ee4d14b70d2514d3b0835fa8838764` 的 Worker 和网页部署至 `r.xlogic.cc`，按要求跳过 GitHub Actions。Cloudflare 版本为 `87876695-9da4-415e-a245-7147da6ef65f`，Worker 模块摘要为 `sha256:e25f67da394e5b61a7b524ee5273d7b130883b30522de70a86804963037f6a8b`。线上健康接口报告 0.6.31，发布脚本核对了静态资源，另行核对了 MCP 的 401 挑战和 OAuth 发现。496 项 Vitest、类型检查、项目源码 ESLint、普通 CW 导航与交互、共享会话端到端回归通过。全仓 ESLint 在既有 `.codex/pstack` 脚本中报告 8 项错误，全仓格式检查另有两处既有差异。

### CW 会话 MCP 工具审批

`npm run test:runtime` 使用真实 Agent 和模拟 Codex，验证单次允许、拒绝、开启时已有的待处理请求、开启后发出的新请求、普通表单拒绝以及重复或已解除请求的拒绝。CW 审批卡片的静态渲染检查核对了服务名、工具名、参数和两个操作按钮。Simular Box 实机调用仍待验收。
