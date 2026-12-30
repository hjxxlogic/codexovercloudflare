# 开发与本机测试

## 单用户长任务部署

在 `scripts/deploy-agent.py --local --binary "$HOME/.local/bin/coc-agent" --push --push-remote github --apply` 增加 `--long-task-history` 可在空闲停服后备份配置，将全局和单会话历史预算分别至少提高到 2 GiB 和 512 MiB，记录数分别至少提高到 100 万和 25.6 万。仅用于有显式配置路径的本机单用户服务，保留更大的已有值和其它配置。安装失败时尝试恢复原配置。

## 本地单账号验证

历史回源集成测试使用 `npx tsx tests/native-history-recovery.ts --retention`，也可分别运行 `--inline`、`--file`、`--file-started`。设置 `COC_TEST_BUILD_DIR` 可指定包含 Agent 和 coc-history-source-tests 的构建目录，默认使用 build。

仅在明确要求跳过 GitHub Actions 时，可使用 `scripts/deploy-agent.py --local-build --local-user USER --binary /absolute/path/to/coc-agent --apply` 给本机单个账号安装本地构建。需要非交互 sudo，保留空闲检查、备份及回滚。该构建未经 CI 验证，不用于正式发布。

## 同机多用户升级

`scripts/deploy-agent.py --local --binary "$HOME/.local/bin/coc-agent" --push --push-remote github --also-local-user x0 --also-local-user x1 --apply` 先验证当前用户，再使用同一份经过 CI 验证的制品更新指定账号的 `~/.local/bin/coc-agent`，最多同时验证四个附加用户，逐个保存证据。需要免交互 sudo。默认等待空闲。仅明确允许中断活动任务时使用 `--allow-restart-active`。从 0.6.37 或 0.6.38 强制升级时，脚本在旧服务停止前记录活动 CW 线程，停止后将恢复清单写入同一数据库，供新版首次启动读取。

## 工具与目录

Agent / CLI 使用 C++17，运行无需 Node.js。构建需要 CMake ≥3.16、Python 3、Git、Boost.System ≥1.71、OpenSSL、libsodium ≥1.0.14、SQLite3 和 nlohmann/json ≥3.7。网页、Worker 和 TypeScript 测试需要 Node.js ≥22.17。Codex `0.164.0` 是已验证基线；程序不固定安装版本，其他版本需兼容使用的 app-server / TUI API。

| 目录                                 | 内容                                                          |
| ------------------------------------ | ------------------------------------------------------------- |
| `native/include/coc/`、`native/src/` | 原生 Agent、CLI、传输、进程、策略和 SQLite                    |
| `native/tests/`                      | CTest、真实 Codex 协议及任务检查                              |
| `apps/relay/src/`                    | Worker、RegistryDO、HostRelayDO 与授权                        |
| `apps/web/src/`                      | React 网页                                                    |
| `packages/channel/`                  | 浏览器端点加密（锁定 libsodium-wrappers）；原生使用 libsodium |
| `packages/protocol/`                 | Zod schema 和 TypeScript 类型                                 |
| `tests/`                             | 协议、集成和浏览器测试                                        |
| `tests/support/`                     | 原生进程 harness 与故障注入                                   |
| `scripts/`、`examples/`              | 初始化、构建部署工具、配置和 systemd 模板                     |

## 构建与运行

```bash
sudo apt-get install build-essential cmake python3 git libboost-system-dev libssl-dev libsodium-dev libsqlite3-dev nlohmann-json3-dev clang-format
npm ci
npm run build:native
npm run setup:local
npm run dev
```

`setup:local` 生成忽略目录中的开发秘密，拒绝覆盖已有配置。开发站点为 `http://127.0.0.1:8787`，本地 owner 密钥在 `.local/owner-secret`；`dev` 显式关闭 Access，不要用于推断生产 Access 策略。授权和 Agent / CLI 运行步骤见 [用户手册](USER_GUIDE.md)。

只编译原生程序可直接运行 CMake：

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j 2
ctest --test-dir build --output-on-failure
```

`npm run build:web` 构建网页；`npm run build` 执行原生/网页构建、TypeScript 检查及 Worker dry-run，不发布。先完成构建再启动集成测试，不要在测试中重新链接同一目录里的运行程序。

网页入口首先导入 `zod-config.ts`，在其他模块创建 schema 前设置 `jitless: true`；不要将配置移到静态 import 后的入口函数体中。`npm run test:markdown` 使用生产构建、真实 CSP 和加密端点夹具，监听 `securitypolicyviolation` 并拒绝 `blockedURI=eval`，避免 Zod 已捕获的能力探测异常漏过 `pageerror` 检查。

## 平台构建

### Ubuntu 20.04 容器

workerd 需要兼容的系统库。旧宿主可用 Bookworm 测试容器，不替换宿主 glibc：

```bash
docker build -f Dockerfile.test -t coc-local-test .
docker run --rm --init -v "$PWD:/workspace" coc-local-test sh -c \
  'npm ci && cmake -S . -B .local/build-container -DCMAKE_BUILD_TYPE=Release && cmake --build .local/build-container -j 2 && npm run build:web && npx playwright install chromium && COC_AGENT_BINARY=.local/build-container/coc-agent COC_CLI_BINARY=.local/build-container/coc-client npm run test:e2e'
```

容器与宿主分开构建目录，避免混用动态库；容器默认 root，会向挂载目录写文件。不要挂入生产凭据。`COC_BROWSER_PATH` 可指定兼容浏览器。

### Linux musl

```bash
docker build -t coc-musl-build - < Dockerfile.musl
docker run --rm -v "$PWD:/workspace" coc-musl-build sh -ec '
  git config --global --add safe.directory /workspace
  cmake -S . -B build-musl -DCMAKE_BUILD_TYPE=Release -DCOC_STATIC_MUSL=ON
  cmake --build build-musl -j 2
  ctest --test-dir build-musl --output-on-failure
'
```

`COC_STATIC_MUSL` 只用于 Linux musl 工具链，不与 sanitizers 混用。静态程序仍读取系统 CA，支持 `SSL_CERT_FILE`，自动更新默认选择 musl 包。

### Windows x64

使用 MSVC、CMake 和 vcpkg，具体构建参数与依赖见根目录 `CMakeLists.txt`、`vcpkg.json` 和 `.github/workflows/checks.yml`。与 CI 使用相同工具链构建并运行 CTest；ZIP 打包由 `scripts/package-release.py` 完成。Windows 文件路径、私有 ACL、TLS ROOT 与手动更新规则见用户手册。

## 检查与测试

```bash
npm run typecheck
npm run lint
npm run lint:cpp
npm test
npx playwright install chromium
npm run test:e2e
```

`npm run test:threads` 在构建后运行会话归档/删除的 CTest、真实 Agent 加密端点与手机 UI 回归；`npm run test:cache` 另验证删除缓存与旧标签页写入隔离。`npm run test:threads:codex` 需安装支持对应接口的 Codex（已验证 0.166.0），创建独立临时 CODEX_HOME，核对真实 JSONL 归档/恢复/删除，不调用模型、不读取用户会话。空的新 Codex 会话不会出现在普通目录，该测试只向自己的临时 rollout 加入合成用户消息，并覆盖不同模型提供商的目录记录。

`npm test` 是 CTest 加 Vitest，不调用模型。其它测试入口、依赖与覆盖见 [测试说明](TEST_REPORT.md)。需要真实模型的 `test:task` 和 `test:native -- --task` 应单独运行。

经授权读取真实用户数据库时，先用 `scripts/state-backup.py backup` 保存私有一致性快照，再运行 `tests/user-database-upgrade.py --snapshot <快照> --output <不存在的私有目录>`。原生辅助程序 `coc-database-upgrade` 只打开 Store；不启动 Agent、Codex 或连接生产中继。脚本核对全部原有表的行数与逐行摘要、升级备份和重复打开，输入快照始终保持原样。不要将用户数据库作为仓库 fixture 提交。

Terminal 专项需要 Linux、Bash、bubblewrap、prlimit 及可用 namespace。缺少工具或非 Linux 可跳过相应原生测试；工具存在但隔离启动失败应修复测试环境，不能绕过隔离。

## 协议与配置维护

C++ 和 TypeScript 均使用两空格缩进。C++ 使用 snake_case 函数、PascalCase 类、RAII、参数数组启动进程及 clang-format；TypeScript 使用 strict、ESLint 和 Prettier。

修改 schema 后运行 `npm run protocol:generate`，用 `npm run protocol:check` 验证生成文件同步。Agent JSON 的校验需同步 `native/src/common.cpp` 与 `packages/protocol/src/index.ts`，保持默认值、范围和未知字段处理一致。

云端只支持原生 DO；测试和部署使用相同后端。修改持久状态需要事务校验、冲突回滚及故障注入，不通过清库消除未知请求。凭据、配置、项目文件和运行任务必须保留。

无邮箱网页授权保留显式认领；无邮箱会话由用户连接后绑定当前邮箱，不自动分配归属。配置、协议和存储只接受当前格式；不执行旧格式导入、补列、时间回填或身份降级。SQLite 新库标记 `user_version=2`，已有完整的版本 `0` / `1` 库保留原记录并单向升级到 `2`；缺列或未知版本的库返回 `UNSUPPORTED_STORAGE_VERSION`；项目目录和浏览器记账同样拒绝不支持的格式。RegistryDO 到期索引补齐尚未完成时返回 `UPGRADE_REQUIRED`。测试应验证明确错误及拒绝前后数据不变，不用删除既有状态让升级通过。

## CI、缓存与发布

`.github/workflows/checks.yml` 覆盖 regression、sanitizers、Ubuntu 20.04、Debian 12、musl 和 Windows x64。Linux 使用按目标隔离的 ccache，musl 另有工具链镜像缓存，Windows 使用 vcpkg ABI 缓存。缓存不跳过来源生成、链接、制品校验或测试。

本地可配置 `-DCMAKE_CXX_COMPILER_LAUNCHER=ccache`，用 `ccache --show-stats` 检查命中。正式部署必须使用准确源码提交的全部必要 CI 成功后的制品，见 [发布操作](RELEASE.md)。

## 不透明中继回归

`npm run test:opaque` 使用真实 Worker、原生 Agent、浏览器密码实现与 Chromium，验证权限绑定、加密业务调用、控制竞争、去重及目录不可见性。CTest 的 `native-endpoint` 验证 Agent 控制权与退休屏障；`native-secure-channel` 和 `secure-channel.test.ts` 验证原生/浏览器互操作和负向密文。

`coc-agent-component` 仅在 BUILD_TESTING 中编译，用于 delivery/runtime/terminal 的内部业务引擎故障测试。它在编译时暴露内部消息入口，不安装、不打包，发布 Agent 不含该入口或运行时开关。完整端点接入由 `test:opaque`、`test:e2e`、projects/operations/configuration/history 集成另行覆盖。UI 合成测试在模拟 Agent 解密后的边界注入故障；不能通过浏览器 HTTP 拦截看到加密请求。

启动修复回归可运行 `ctest --test-dir build -R native-startup-repair --output-on-failure`（POSIX）。该测试用临时 PATH 中的假 Codex 验证 Client 配置故障、提示词不含配置内容、禁用开关、help 不触发，以及 Agent 跨 30 秒重试只诊断一次；不调用模型。其他故障注入测试若不应触发真实诊断，应设置 `COC_NO_STARTUP_REPAIR=1`。

`native-client-startup-repair` 使用假 Codex 和回环 HTTP/WebSocket Relay，验证 attach/connect 的版本校验、连接拒绝、缓存初始化故障、TUI 初始化前失败及 initialized 后故障的诊断边界，不调用模型。该测试需允许本机 socket；`ctest --test-dir build -R startup-repair --output-on-failure` 可运行两项修复回归。

普通 CW 排队回归：构建原生程序后运行 `npm run test:queue`。测试使用隔离 Agent、模拟 Codex 与回环 HTTP/WebSocket，无模型调用，覆盖可靠入队去重、取消、优先执行、等待真实轮次结束、停止失败、跨控制端管理，以及 Agent 重启后保留排队与未知执行状态。`npm run test:opaque` 覆盖真实加密通道、忙碌输入区、刷新恢复和手机队列截图。`test:ui` 联合当前导航与请求恢复、语言 / 草稿、模型和审批行为回归；`test:ui:navigation` 仅验证导航，`--behavior` 可单独复现行为，其中通过真实 IndexedDB 完成回调屏障验证草稿恢复期间输入禁用、控制握手等待及恢复后原文完整。旧布局仅供 `--legacy-layout` 历史复现。CI regression 包含原生队列及加密浏览器检查；需要本机 socket 与浏览器执行权限。

旧库升级演练使用 `python3 tests/legacy-upgrade.py --legacy-source <独立旧源码目录> --agent build/coc-agent`。CI 固定旧源码为 `666d1af`，编译其原 Store 创建 SQLite 0/1，再验证备份、写入失败后的重试、旧程序拒绝版本 2、新 Agent 沿用配置和项目连续启动两次。POSIX 文件大小限制仅施加于隔离子进程，不耗尽宿主磁盘。该演练不安装 Agent，也不连接线上目标；正式安装仍需同一准确提交的成功 CI 制品。自动更新演练、默认 E2E 入口与公共原生 Agent 测试 harness 固定 `COC_NO_STARTUP_REPAIR=1`，避免测试启动失败触发修复模型；专门的启动修复测试使用自己的隔离模拟程序。

会话连接生命周期专项：构建网页后运行 `npx tsx tests/ui-stability.ts --session-lifecycle`，验证同一会话从启动中变为就绪时自动建立控制连接，以及结束后清理控制连接、不因网络恢复或页面可见性变化重新附着；也纳入默认 `test:ui`。

活动会话专项：`npm run build:web && npx tsx tests/ui-stability.ts --active-sessions` 使用 100 条较新的历史记录及分页活动目录，验证欢迎页优先显示、直接进入对应主机 / 项目、左侧活动记录补齐、项目切换、状态颜色与手机布局；也纳入默认 `test:ui`。单元测试 `tests/web-active-sessions.test.ts` 覆盖全部活动状态分页、游标异常、历史游标保留及迟到状态 / 删除屏障合并；`tests/session-history.test.tsx` 覆盖排序与文字状态。

工具展示专项：`npm run test:tools:web` 用隔离 Vite 入口和 Chromium 验证文件 diff、MCP、命令分页未完成时的前缀显示、分组收起暂停／展开续读、MCP 与推理通知、revision 替换、读取完成停止请求、移动布局及键盘展开，不调用模型或读取真实凭据。单元测试 `web-tool-presentation.test.tsx` 验证 JSON 每个前缀、转义、安全回退、各类型展示、生命周期状态和事件合并；CI regression 包含该浏览器入口。

### 统一导航专项验证

`npm run build:web && npm run test:ui:navigation` 使用本地模拟接收端检查新版左栏、设置、工作面板、文件预览和管理界面，无原生 Agent 或模型调用。`npm run test:markdown` 检查富文本。r2 上线可运行 `node node_modules/tsx/dist/cli.mjs scripts/verify-web-navigation.ts --access-config <0600 文件> --owner-secret-file <0600 文件> --host <现有隔离测试主机> --output .local/<目录>`；仅检查 Web，不创建会话或启动 Terminal，临时网页授权在结束时撤销。不要将它解释为完整发布门禁通过。

自动更新完整演练：干净构建后运行 `python3 tests/native-update.py --automatic --busy`，覆盖空闲安装、关闭状态库后重启及活动会话结束前不替换程序。可设置 `COC_LEGACY_FIXTURE=<旧源码>/build/coc-legacy-upgrade`，以准确旧版创建的数据库和项目登记验证自动更新保留原配置与账本；CI 固定运行此组合。测试下载服务与全部安装目录均位于临时环境。

浏览器流程定位可用 `npm run test:e2e -- --skip-tui` 跳过两段原生 TUI 专项，仅用于加快重现；其余初始化和浏览器检查照常执行。最终本机与 CI 门禁仍必须使用不带该参数的完整 E2E，并设置 `COC_TEST_TERMINAL=1` 验证真实 PTY。

部署回归还包括 `python3 tests/deploy-agent-recovery.py`（SQLite 升级后禁止单独回退旧二进制、停止恢复拒绝活动会话）及 `python3 tests/deploy-downloads.py`（已完成 CI 下载与当前原生构建输入的一致性）。两者已加入 regression 作业。

`npm run test:billing` 并行运行三个独立的原生空闲、读取和重试场景；每组使用独立端口、临时状态及进程，保留生产 30 秒重连 / 90 秒 Pong 时限和全部断言。等待全部场景完成后，任何一组失败均返回非零状态，并输出每组耗时。单独排查仍可使用 `npx tsx tests/native-demand.ts`、`npx tsx tests/native-refresh.ts` 或 `npm run test:retry`。

## 邮箱自助授权设置

`wrangler.jsonc` 声明 `SETTINGS` KV 绑定，不硬编码 namespace ID；Wrangler 部署按 Worker 创建或复用绑定，本地开发使用本地 KV。`scripts/deploy-cloud.py --target r2` 保持 r2 Worker 独立，并拒绝绑定固定生产 SETTINGS namespace 的配置。KV 仅保存开关；DO 授权与 Agent SQLite 不变。部署不会自动开启功能；需先配置测试域的 Access 邮箱入口与原生 Service Auth，再由已登录的平台管理员在网页开启。入口允许哪些邮箱由 Access 策略决定。

测试入口：`vitest run tests/cloudflare-access.test.ts tests/device-auth.test.ts` 覆盖真实签名身份、管理员开关、持久化、配对、跨邮箱拒绝、撤销与批准邮箱；`tsx tests/browser-access.ts` 覆盖管理设置、首次配置引导与配对完成后的刷新，截图保存在忽略的 `.local/browser-access/`。`python3 tests/cloud-deploy.py` 检查 r2 不共享生产 KV。

在 Linux 构建原生程序后运行 `npm run test:ide-relay`，使用本地 workerd、真实 Agent 和临时 Unix socket 验证 IDE 数据通道。

## Worker MCP

运行 `./build/coc-upload-tests --large` 可在临时目录完整写入和读回 1 GiB，验证中途续传与整文件摘要。请为测试卷留出超过 1 GiB 空间。默认 CTest 用稀疏文件检查边界。

部署使用 wrangler 配置中的 CollaborationDO 及 OAUTH_KV。生产协议入口为 `https://r.xlogic.cc/mcp`。用 `python3 scripts/configure-mcp-access.py --token-file <令牌文件>` 检查 Access 应用，增加 `--apply` 创建公开协议路径。CoC 登录页和 `/authorize` 保留既有 Access 认证。令牌文件保留在受信机器上。

本地用 `npm run build:web` 后运行 `npx tsx tests/opaque-e2e.ts --agent /path/to/coc-agent`。测试使用临时主机、真实 Worker 与 MCP SDK、Chromium 及模拟 Codex。

`npm run test:opaque` 覆盖 MCP 项目权限、文件传输、工具预览与续读，以及传给模拟 Codex 的执行参数。文件测试用 Python 3 运行 `scripts/mcp-transfer.py`，通过临时链接往返传输超过 20 MiB 的随机文件。运行 `npm run test:uploads:web` 检查浏览器 Blob 恢复和旧上传记录兼容性。Worker 使用 Web Crypto，网页按块计算大文件 SHA-256。运行 `npm run test:ide-relay` 检查中继打包兼容性。真实执行需要 Linux 或 macOS、可用的 Codex 沙箱及 PATH 中的 python3。用临时项目分别配置 `workspace-write` 和 `read-only`，授权该临时项目，运行 `print(6*7); open("result.txt","a").write("ok")`，检查两次均输出 42、仅可写模式成功追加。重试相同请求应只追加一次。该操作不调用模型。
