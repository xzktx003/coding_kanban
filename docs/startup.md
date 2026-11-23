# 启动、编译与更新

全新受控可见窗格宿主可增加 `--refresh-workspace-dir`，为不同私有profile选择同一已有项目。要求service/domain/control齐全，项目路径规范、用户拥有、无符号链接且非world-writable；允许0775开发目录。原 `--project-dir` 仍是本profile内的新私有空目录；公共目录不得与私有运行/控制/连接/登录目录交叠，启动前重查，不创建、不清空、不改项目权限。该参数不启动/切换服务，也不自动注册profile，见 [公共工作目录](designs/codex-mode-audit-20261014/refresh-shared-workspace-20261016.md)。

刷新传输实验不由 `pnpm dev` 自动开启：只有服务端固定profile注册可显式选择 `webSocketCompression: true`，无需也不提供HTTP/浏览器开关。它只改变浏览器WS压缩协商，回环不重复压缩，解压后大小和队列预算保持；正式启用仍待完整验收，见 [缓存与传输核对](designs/codex-mode-audit-20261014/refresh-websocket-transport-20261016.md)。

刷新隔离候选的 `startPrivateService` 会在发布 ready 前启动独立账号观察进程并保存初始授权锚，随后 manager 可重建而不改绑旧 native。观察器退出、锚缺失或账号撤销均拒绝新接入，不自动重建观察器、不停止原任务；该观察进程自动纳入资源测量。旧候选目录不得静默补写，默认开发入口仍不启用刷新候选。见 [持久授权启动边界](designs/codex-mode-audit-20261014/refresh-native-authority.md)。

推荐入口是仓库根目录的 `pnpm dev:restart`（等价于 `./scripts/restart-dev.sh`）。它先完成构建，再重启本仓库前后端，最后分别检查 Node 网关、前端和会话运行层。启动成功后使用输出的 `Open` 局域网地址；例如 HTTPS `https://10.30.0.22:8484/?mode=session`，实际主机、端口及协议以 `.env` 和输出为准。

## 首次安装

需要 Git、Node.js `^20.19.0 || >=22.12.0`、pnpm 10.13.1。默认会话运行层使用 TypeScript / Node.js，无需 Rust 工具链。原生终端和 SQLite 依赖在缺少平台预编译包时需要 Python 3、C/C++ 编译工具；语音推理使用独立外部可执行程序。Linux 重启脚本需要 Bash、curl、lsof、setsid、ps 和 readlink；默认 HTTPS 需要 mkcert 或 OpenSSL。安装示例见 [README](../README.md#环境要求)。

```bash
pnpm install --frozen-lockfile
cp .env.example .env  # 仅首次执行；不要覆盖已有配置
# 编辑 .env 中的主机、端口、证书及可选配置
pnpm dev:restart
```

首次安装会下载 Node 依赖并准备平台原生组件；随后编译 shared 和 TypeScript 会话运行层。依赖缺失、构建失败、无效端口或其他仓库占用端口时，脚本报错退出；这些检查都发生在停止已有服务之前。脚本不会自动安装系统工具或覆盖本机配置。

## 日常启动与拉取更新后

```bash
# 首次安装或手动拉取源码后执行；在线确认更新会自动完成这两步
pnpm install --frozen-lockfile
pnpm dev:restart
pnpm session:status

# 显式替换本仓库已确认归属的 session-runtime；官方共享 daemon 单独管理
pnpm dev:restart --restart-runtime
```

`dev:restart` 会编译 shared，并构建 `packages/session-runtime/src` 至 `dist`。没有存活会话服务时，默认使用当前 Node 可执行文件启动 `packages/session-runtime/dist/main.js`。随后保存可迁移的终端状态，重启本仓库 Node/Vite；前端固定绑定 `0.0.0.0`，使用指定端口，端口冲突不会静默换端口。HTTPS 默认开启。局域网会话界面依赖浏览器安全上下文（例如 `crypto.randomUUID`），应保留 HTTPS 并信任证书；`WEB_HTTPS=0` 仅适合终端模式或 localhost 调试，不作为局域网会话入口。

看板的在线更新在用户确认 fast-forward 后会自动等待目标版本、运行 `pnpm install --frozen-lockfile`，再执行 `pnpm dev:restart`。用户无需另行安装依赖或再次确认重启；运行中的独立会话服务和 Agent 会复用（包括升级前的 legacy Rust 服务）。更新日志保存在 `.dev-runtime/online-update.log`。若页面没有恢复，先查看该日志，再按下方步骤手动运行依赖安装和重启命令。

运行中的会话服务和 Agent 默认保持复用。重启后端不会重启独立运行层；前后端准备完毕但会话健康检查失败时，脚本返回非零状态并输出运行层日志路径。

自动替换过期构建之前，同时核对Codex活动列表和健康响应中的`ownedAgents`标量元数据。任何Claude/ACP连接（包括初始化、待审批和未知投递）均保留，私有Codex活动轮次也保留；旧服务缺少完整计数时不能视为零，延后替换。共享daemon的Codex任务可跨看板运行层替换继续，但这不代表运行层自有Claude/ACP进程也独立存在。

显式 `pnpm dev:restart --restart-runtime` 在归属PID和构建身份均核实时执行维护，按用户明确要求结束该运行层自有连接/私有任务；活动探测失败会明确报告“部分活动未知”，不称作空闲，也不因此阻挡已授权维护。归属不明、构建身份未知或健康不可读仍不替换。脚本只向已核实的运行层PID发信号，不向进程组或官方daemon发信号；新版`codexBackend: shared-daemon`表示官方Codex任务继续保留。独立CLI、其他工作树和原生宿主均不是清理目标。

同一包目录和入口可能使用不同`SESSION_DATA_HOME`运行多个独立服务，不能把这些候选认定为“孤儿”。现在只读报告同入口候选，普通更新和显式维护均不自动向它们发信号；需要清理时另行核实实际数据域和进程创建身份。[替换保护验收](designs/session-mode-implementation-20261029/runtime-replacement.md)记录具体边界。

新启动的默认运行层连接官方 `codex app-server daemon`，与连接同一执行域的 CLI 共享真实线程、任务、队列和审批，不再创建私有 `codex app-server`。默认控制路径由运行环境的 `CODEX_HOME` 决定；缺少默认服务时，`SESSION_CODEX_DAEMON_AUTO_START=1` 允许调用官方 `daemon start`，设为 `0` 则只附着。可选 `SESSION_CODEX_DAEMON_SOCKET` 必须是已存在且归属、权限核实通过的私有 Unix socket，显式配置不会自动启动另一个服务。看板不调用 daemon stop/restart/update，也不在失败时回退私有实例。

`CODEX_PATH` 应指向部署选定的官方 CLI；本次隔离原生验收版本为0.165.0，不能据此推断任意旧版本均支持共享控制协议。升级 CLI 与替换看板运行层是不同的维护动作，既有私有运行层和未知队列不会被自动迁移。CLI 启动的已有任务需要显式“连接实时交互”才附着审批/轮次订阅，历史读取、后台预热和浏览器刷新不隐式resume。协议及实际双客户端验收见[官方共享服务](designs/session-mode-implementation-20261029/official-daemon.md)。

## 后端热更新的依赖保护

`dev:app` 使用 `scripts/watch-server.mjs` 监听后端/shared 源码及 workspace 的依赖清单、锁文件。首次启动或清单变化时先运行 `pnpm install --frozen-lockfile`，每次替换前编译 shared。候选进程先加载实际网关模块并核对启动配置，等待监视器发出激活信号。旧进程退出后，候选进程才加载运行状态、启动服务和监听原端口。同一批变更合并处理，准备期间再保存生产源码会舍弃过期候选。测试文件和 shared 的 `dist` 变更不会触发网关替换。

安装、编译、候选模块导入或配置验证失败时保留当前网关，修复后保存生产源码或清单可重试。模块准备限时 30 秒。实际监听和启动钩子仍可能在切换时失败，沿用有限的崩溃恢复。交接会结束旧网关的会话事件流并释放上游订阅，已进入的写请求沿用原有关闭期限。独立会话运行层继续执行，浏览器按原游标续接。代理会关闭被上游截断的会话事件响应，避免浏览器误以为仍然在线。见 [断线修复与浏览器验收](session-codex-connection-recovery.md#2026-11-22-网关热更新和实时续接)。

工作区 Git Diff 单次读取最多处理 200 个文件、累计补丁 16 MiB、耗时 20 秒；达到上限时返回部分结果并标记 `truncated`，界面会说明行数统计只覆盖已展示内容。

网关意外退出（包括 OOM 后的退出信号）会经同一依赖准备与串行队列按 1/2/4 秒重试，连续失败最多三次，耗尽后明确记录原因并等待源码/清单保存。存活至少 60 秒或显式保存后恢复重试预算；计划热更新、关闭 watcher 会取消待执行恢复，避免双重启动。仅恢复 Node 网关，已有独立会话运行服务、原生宿主和 Agent 保持原进程。此措施恢复掉线服务，不能作为内存泄漏已解决的证据；OOM 现场仍需保留日志并调查增长来源。

相关回归：`node --test scripts/watch-server.test.mjs scripts/finalize-online-update.test.mjs`，包含真实隔离 watcher 进程在安装失败时保持旧网关存活、修复后替换及关闭子进程检查。局域网入口仍使用 `dev:restart` 输出的 HTTPS 地址与 `.env` 端口，前端绑定 `0.0.0.0`。

## 远程更新预检

启用自动检查后，后台按配置间隔获取当前分支配置的上游。落后时使用临时索引副本刷新文件状态，执行 Git 快进预检。提示可查看与上游重叠的路径，其中区分实际不同、内容一致和未核实的文件。内容一致的文件仍可能因未暂存或未跟踪而阻止快进。

本地文件阻止更新时，每 15 秒对已有上游引用重新做本地预检。处理文件后，即使上游提交没变也能恢复「远程有新版本」。手动「重新检查」只检查。只有「拉取并更新」会重新核对分支、上游和实时工作区、尝试快进，并在成功后进入原有的热更新与会话恢复流程。快进禁用 Git autostash，并保护会被覆盖的未跟踪文件和忽略文件。

2026-11-22 隔离仓库浏览器验收使用真实 Git、网关更新接口及 LAN 前端。重查按钮只调用检查接口，清除阻塞后同一上游提交自动恢复可更新，点击确认后才快进并恢复页面。服务端测试另外核对原索引字节、分叉、相同内容的暂存文件、未跟踪与忽略文件，以及确认后出现的新本地修改。见 [浏览器回归](../tests/e2e/hot-update-session-restore.spec.ts)。

## 构建和运行版本是两件事

| 命令 | 作用 |
| --- | --- |
| `pnpm dev:prepare` | 只编译 shared / 默认 TS 运行层，不重启服务 |
| `pnpm dev:restart` | 准备完成后重启前后端；仅过期构建替换已确认归属的运行层 |
| `pnpm dev:restart --restart-runtime` | 同上，并重启当前或过期的本仓库运行层 |
| `pnpm dev` | 相同构建准备后在当前终端启动前后端，默认 HTTP |
| `pnpm session:build` | 先构建 shared，再编译 TS 会话运行层至 `dist` |
| `pnpm session:status` | 检查会话健康、归属和实现；TS 比较全部 JS 构建指纹，legacy 比较可执行文件身份 |
| `pnpm check` | 依次构建 shared、TS 会话运行层、Node 后端和 Web，并执行类型检查 |
| `pnpm session:check` | 先构建 shared，再检查 TS 会话运行层类型 |
| `pnpm session:test` | 先构建 shared，再运行 TS 会话运行层测试 |
| `pnpm session:clippy` | 历史命令名兼容入口，目前等同于 TS 类型检查 |

当状态显示“运行中的二进制与磁盘构建产物不同”，当前 Agent 仍使用已有运行代码，新构建尚未激活。TS 服务的身份记录保存启动前整个 `dist/**/*.js` 的 SHA-256 指纹，状态命令比较磁盘当前产物；legacy 服务仍比较 Linux 可执行文件身份。这个检查不等同于源码版本或完整功能验收；非 Linux、记录不完整或无法核对归属时明确显示无法判断。

默认入口改成 TS 后，已有 legacy Rust 服务继续复用，状态命令会明确提示。构建、网关热更新、改变 `SESSION_RUNTIME_BIN` 都不会替换存活运行服务。应在任务结束并确认安全窗口后安排显式切换，不能通过删除 `runtime.json`、启动锁或重复启动来绕过存活服务检查。迁移范围和行为验收另见 [TypeScript 迁移清单](session-typescript-migration.md)。

`session:status` 不发送停止命令；健康接口沿用现有管理器行为，服务已退出时可以重新启动，仍存活但不可用或身份无法核对时不会强杀或重复启动。启动锁避免两个网关同时创建服务，持久身份以原子替换写入。损坏身份或无法判断归属的锁会明确报错，先保留记录、日志和相关进程再排查。禁用会话模式时只报告配置状态，不检测终端健康。

## 可选配置

- 仅使用终端模式：`.env` 设置 `SESSION_MODE_ENABLED=0`，启动准备跳过会话运行层构建。
- 已有自定义产物：设置 `SESSION_RUNTIME_BIN` 为可执行文件。相对路径统一从仓库根目录解析；启动准备只校验文件，不代为编译或覆盖它。
- 默认 TS 入口由 Node 启动，无需执行权限；`SESSION_RUNTIME_BIN` 是独立可执行程序兼容接口，不能直接填入没有启动器的 JavaScript 文件。
- 会话数据：保持 `SESSION_DATA_HOME` 一致以恢复项目和关注记录；独立联调必须使用独立目录、端口和 CLI 配置目录。

### Codex 模式的独立常驻宿主

`pnpm dev` / `pnpm dev:restart` 不启动官方 Codex 宿主。若 `/api/native-codex/status` 返回 `available:false`、原因“Codex 宿主暂未配置”，先检查网关实际加载的 `NATIVE_CODEX_UPSTREAM_URL` 和 `NATIVE_CODEX_RUNTIME_RECORD`，再检查对应独立宿主；会话模式可用不代表 Codex 宿主存在。

使用维护入口 `pnpm --filter @agent-orchestrator/native-codex-host service --config /absolute/private-service.json`，由显式配置的服务管理器保持运行。配置为 owned `0600` JSON，填写本机 code-server、未修改官方 `.vsix`、Codex CLI、两个独立端口、短 owned `0700` 运行目录和固定记录路径。服务每次分配新目录，仅在本次 launcher 身份匹配且 HTTP 健康后原子发布固定记录；启动失败保留旧记录，不接管已有监听器。参数及授权模式见 [宿主说明](../packages/native-codex-host/README.md#managed-native-host)。

网关 `.env` 将 upstream 指向配置的 loopback HTTP 端口，runtime record 指向固定记录文件，再通过现有 watcher 加载网关配置。正式浏览器仍从同源局域网 HTTPS 入口访问，例如 `https://10.30.0.22:8484/?mode=codex`；端口和路径必须按部署填写。账号和历史仅在用户明确授权后配置 `sharedCodexHome`，只复用连接则使用互斥的 `connectionProfileHome`。本机配置、用户服务和运行文件不提交 Git。

验收顺序：服务进程与 `/healthz` → `/api/native-codex/status` → 实际浏览器中的官方界面 → 原生输入框鼠标点击和未发送草稿输入。首次使用须完成官方引导；仅 HTTP 200 不能证明原生编辑器已激活。`sendAvailable` 指兼容性受限的旧公共输入桥，当前 Codex 模式使用各窗口的官方输入框。常驻服务不启用实验刷新原型，也不替换正在运行的会话服务或 Agent。

需要分开启动时，先运行 `pnpm dev:prepare`，再在两个终端分别运行 `pnpm --filter server run dev:app` 和 `pnpm --filter web run dev:app`。前台方式不释放占用端口，也不执行重启脚本的证书准备；局域网会话必须使用 HTTPS 推荐入口；前台 HTTP 调试请在本机通过 localhost 访问。Ctrl+C 停止前台前后端不会自动停止独立会话服务。

## 故障定位与验收

1. 在线更新后仍提示依赖缺失：查看 `.dev-runtime/online-update.log`；需要手动恢复时运行 `pnpm install --frozen-lockfile` 和 `pnpm dev:restart`。Node 版本不满足时先切换版本。
2. TS 编译或原生 Node 依赖安装失败：先运行 `pnpm install --frozen-lockfile`，再按首个错误修复并运行 `pnpm session:check` / `pnpm session:build`；已有服务仍保留。
3. 端口被其他工作区占用：修改本仓库 `.env` 端口，或确认归属后自行处理；脚本不会清理外部进程。
4. 前端可打开但会话不可用：运行 `pnpm session:status`，检查输出中的运行层日志及 `.dev-runtime/server.log`；不要把 `/api/health` 成功当作会话验收。若接口提示“会话服务尚未启动”，还须核对网关进程实际继承的 `SESSION_MODE_ENABLED`；启动环境中的 `0` 会禁用会话，即使 `.env` 没有这一项。需要会话模式时，在本机 `.env` 显式设置 `SESSION_MODE_ENABLED=1`，再执行 `pnpm dev:restart`。
5. 在同网段设备打开输出的 `Open` 地址，确认页面加载和会话连接；服务器本机的 HTTP 检查不能代替其他设备连通性检查。

### 所有终端同时重连后很快恢复

先看 `.dev-runtime/server.log`：`Gateway exited unexpectedly` 之前的异常栈和退出码说明真实崩溃；仅出现 `Building shared before gateway replacement` 也可能是源码保存后的计划热更新，不能一律认作自动崩溃。核对监听端口进程的 PID 变化，避免把单个终端断线误判为后端重启。

2026-10-21 的四次现场为 `ssh2.Client` 的未处理认证失败。SFTP 连接必须持续监听错误，并按 Client 身份释放自身，不能用一次性错误监听或全局吞错处理；认证失败仍向相应请求报告，不应让其他终端断开。源码红绿灯、实际 Node 子进程回归和范围见 [后端退出记录](backend-restart-ssh-errors.md)。

### 终端一直显示“服务已更新，等待恢复 tmux 会话”

这是网关从持久快照加载卡片后的待恢复状态，不代表 tmux 窗口已经消失。检查 `POST /api/agent-sessions/restore-managed` 是否完成，再检查 `tmux list-sessions` 能否在几秒内返回。只确认 `/api/health` 正常不足以验收终端恢复。

如果查询卡住，可通过 tmux 服务进程的 `/proc/<pid>/limits` 与 `/proc/<pid>/fd` 数量检查文件描述符是否耗尽。确认 PID、用户和控制 socket 的归属后，可在现有硬上限内提高该进程的软上限；不要重启 tmux 服务、杀死 pane 或清理未知客户端。此次现场将软上限从 1024 提高到 8192 后恢复查询；这属于运行进程调整，不会自动持久到新 tmux 服务。

网关现在在 `preClose` 阶段释放自己管理的 PTY 客户端，避免 HTTP/WebSocket 排空拖延清理；不结束 tmux pane 中的 Agent。tmux 本机查询默认最多等待 5 秒，远程 SSH 查询最多等待 10 秒，超时只回收该次查询子进程并报告失败。同步历史和选项查询也有对应上限。

2026-10-09 验收：两项失败用例先红后绿；恢复、关闭与查询相关 36 项测试通过；隔离 tmux socket 连续三次创建/关闭网关，客户端数每次回到零，原 pane ID 与进程 PID 不变。PTY 既有回归首轮 21 项通过，1 项带点名称的客户端就绪测试触及其 1 秒时限，定点复测通过。共享包/后端构建和最终类型检查通过。

通过实际局域网 HTTPS 页面 `https://10.30.0.24:8484/?mode=terminal` 验证恢复接口返回 200、33 个本机 tmux 卡片在线、等待提示清零、真实终端 WebSocket 历史回放完成，页面脚本无错误。2 个远程会话不可访问，10 个 direct PTY 保持手动恢复；未重新启动它们。现场数据、日志和浏览器记录保存在被忽略的 `.dev-runtime/tmux-recovery/`，未验证另一台物理设备访问。

脚本回归：`node --test scripts/*.test.mjs`；运行层管理器回归：`pnpm --filter server exec tsx --test src/services/session-runtime-manager.test.ts`。联调应在隔离目录通过真实 `pnpm dev:restart` 验证首次启动、重复启动复用运行服务、准备失败保留原进程，再检查局域网页面及 API。


### 历史验收（2026-10-08，原 Rust 默认入口）

- `pnpm dev:prepare`：shared 与默认 Rust 增量编译通过；当前运行层 PID 保持不变。
- `pnpm check` 通过；脚本测试 95 项、运行层管理器测试 3 项通过。
- 独立副本、独立端口和数据目录实际执行启动及重启，确认复用同一 Rust PID / instance；故意设置不存在的运行层产物时，命令失败且三个服务的 PID 不变。
- 浏览器通过独立 **HTTPS 局域网地址** 验证前端代理的两层健康接口、会话/终端切换、刷新和手机尺寸；`dev-startup.spec.ts` 与 `session-mode.spec.ts` 的导航用例共 2 项通过。旧导航用例引用已移除的顶栏选择器，此次已改为校验当前导航。
- HTTP 局域网试运行暴露出浏览器安全上下文限制，已在指南和脚本输出中明确要求会话入口使用 HTTPS。未声称独立物理手机或另一台同网段设备已验收。
- 测试服务结束后清理；当前正式会话运行层保留。日志位于本机被忽略的 `.dev-runtime/startup-refresh/`，不提交证书、数据和截图。

### 终端历史文件读取失败或看板为空

终端记录使用 `SESSION_STATE_PATH`（默认 `.dev-runtime/agent-sessions.json`），浏览器分组和排版另存于该设备的 localStorage。历史文件损坏或不支持时，网关明确报错并阻止覆盖原文件；只有文件不存在才按首次启动处理。重启脚本也不会用空接口结果覆盖已有非空历史或损坏文件。先备份现场，再用已验证快照恢复原 ID，不要通过重新创建会话替代历史恢复。仅恢复仍存活的 tmux；direct PTY、已消失及不可达目标保留手动恢复，不自动重跑历史命令。

实际恢复的只读浏览器验收可设置 `TERMINAL_RECOVERY_LIVE=1` 并运行 `tests/e2e/terminal-history-recovery-live.spec.ts`；测试用独立浏览器存储验证分组刷新关联，不读取或覆盖用户设备布局。

## 文件监听配额降级（2026-10-14）

TypeScript 运行层的文件监听遇到 EMFILE/ENOSPC 时，使用 500 ms 的元数据轮询降级。每个登记路径最多保存 4096 项轮询元数据，stat 并发上限为 8，递归目录仍遵守原 maxDirectories 边界；超过预算明确报错，不无限扫描。合并同一路径/别名的引用，取消监听和关闭服务时释放计时器与快照，不终止其他监听进程。此运行层改动经编译后仍按既有活跃 Agent 安全窗口启用，不因网关热更新而隐式替换运行进程。

### 2026-10-14 开发网关监听配额降级

`scripts/watch-server.mjs` 对 EMFILE/ENOSPC 使用整组元数据轮询降级，避免 Node recursive 监听部分注册后漏掉源码保存。每条路径快照最多 4096 项，不读取正文或追随符号链接，默认 1 秒扫描且不重叠，退出时关闭定时器。权限和其他错误不冒充配额耗尽。降级不改变依赖准备、失败保留旧网关、保存重试及独立运行层复用规则；覆盖真实子进程启动与模拟晚到配额错误的测试在 `scripts/watch-server.test.mjs`。现有 watcher 进程不会因脚本更新自行重启。

原生刷新候选路径的显式隔离启动：新宿主的 `--refresh-service-config` 和 `--refresh-domain` 仅接入已验证的私有服务；检查发生在登录副本导入和扩展安装前，失败不重启服务。可选 `--reconnection-grace-seconds` 为 1–300 秒（该显式模式默认 60），不是 thread TTL。独立客户端路由由服务端按 UUID 注册，`/?mode=codex&nativeClient=<UUID>` 只选择已注册宿主；关注集合共用，布局、原生状态目录和连接分别隔离。默认 `pnpm dev`、正式运行服务和已有 Agent 不因这些参数改变。完整参数及当前红灯见 [组件说明](../packages/native-codex-host/refresh-prototype/README.md#explicit-private-host-and-client-routing) 和 [持续验收](designs/codex-mode-audit-20261014/refresh-recovery-progress-20261015.md)。

原生宿主沿用显式代理地址，并只保留 `NODE_USE_ENV_PROXY=0/1`，未设置时不启用；任意继承的 NODE_OPTIONS 仍被自有 provider preload 替代。实际代理支持取决于 code-server 自带 Node 版本，本轮为 v24.21.0。首次模型公告由原按钮完成准备，不能通过改 feature flag 跳过；完整刷新计时仍包含出现的遮罩等待，见 [初始化核对](designs/codex-mode-audit-20261014/refresh-initialization-proxy-20261016.md)。

code-server 在创建 extensionHost 前清除 NODE_OPTIONS。新宿主派生内部 code-server 路径标记，自有父进程 shim 仅对固定 bootstrap/type/ESM/companion scope 的 fork 加入固定 execArgv preload；其它子进程和未知包布局不扩大注入。该机制不迁移存量宿主或改其参数；26.51007.21434 的精确 provider/发送兼容性及钩子恢复见 [实际 fork 验收](designs/codex-mode-audit-20261014/refresh-preload-fork-20261016.md)。

已有独立控制进程时，可显式增加 `--refresh-control-root` 固定控制与 native 双重身份，绑定每个新 CLI 的只读账号观察并在实际写入前核对。控制进程及账号变化只关闭自己的旧连接，owner 显式退出不停止 native；参数由 launcher 命令行或对应显式 `NATIVE_CODEX_*` 环境配置读取，不由 HTTP 传入。真实 ChatGPT/官方 GUI 和完整性能关卡仍未通过，详见 [桥接授权](designs/codex-mode-audit-20261014/refresh-bridge-authorization.md)。

全新受控宿主可用 `--restore-visible-windows` 替代 `--auto-open-new-chats`，将初始及恢复目标交给网页当前可见窗格；它要求上述 service/domain/control 三项，与自动首开和 fixture 启动互斥。VS Code 旧编辑器列表自动恢复也由新宿主配置关闭。缺失受控记录拒绝接入该模式，不隐式迁移存量实例；实际开发入口、三端草稿与剩余两秒关卡见 [可见启动验收](designs/codex-mode-audit-20261014/refresh-visible-startup-20261016.md)。

生成的隔离 CLI 包装器每次执行都重查固定服务域、代次、PID 和 Linux start ticks，连接打开后、initialize 转发前再次核对；失效不附着新实例。保温管理器启动在线程操作前核对两次原生只读账号/工作区身份及初始通知，等待有界（默认 15 秒）。这些步骤失败只关闭自己的连接，不重启服务或停止任务。手机验收按用户确认使用 iPhone 16 尺寸模拟，参数、浏览器引擎和系统键盘边界记入原始结果。


### 崩溃恢复的瞬时失败与并发更新（2026-10-15）

网关已退出或尚未启动时，依赖／shared 编译暂时失败会继续使用同一 1/2/4 秒、最多三次的恢复预算重试；不再打印“保留当前网关”后永久等待源码变化。仍存活的网关遇到准备失败继续保留，避免故障更新影响在线服务。源码重建成功会清除旧崩溃重试定时器，防止刚启动的新网关又被过期定时器替换；正常停止会取消全部重试。

`scripts/watch-server.test.mjs` 使用独立目录和自有进程复现“崩溃后编译一次失败”和“编译期间崩溃、编译先完成”两个红灯；要求无需再编辑文件即可恢复、旧定时器不重复重启、独立会话进程始终存活。该机制处理退出后的恢复，不将所有内存增长或活进程无响应都解释成已根治。

本轮已通过 `pnpm dev:restart` 激活前端／网关／watcher 改动。重启后网关 PID 4181099，前端 PID 4181473，均监听 `0.0.0.0`；网关 `/api/health`、会话 `/api/session/health` 及局域网 HTTPS 代理健康接口均为 `ok`，入口返回 HTTP 200。独立会话运行层仍为 PID 1970238、instance `ee0a5cf8-a420-457d-9474-823f2694b353`，没有停止现有 Agent。仍复用 legacy 运行层，本轮未修改其源码，不把新编译的 TS 运行层误报成已启用；旧日志保存在被忽略的 `.dev-runtime/server.before-send-hardening.log`。局域网入口从本机按 LAN 地址验证，未冒充另一台物理设备验收。

## 界面加载失败的恢复

若会话／Codex 工作台显示「界面加载失败」，可展开「错误详情」复制最多1000字符的具体异常。错误边界只保留纯文本消息，不持有 Error／stack／组件正文，也不上传诊断。点击「重新加载界面」会显式重新加载当前文档：React.lazy 会缓存被拒绝的加载结果，只重置错误边界无法恢复这种模块失败。不会自动刷新、清理本地存储或调用任务 start/resume/steer/interrupt；界面恢复不代表已查明首次异常的根因。

2026-10-28 现场检查：前后端与会话健康正常，新开页面、两个关注标签切换和刷新恢复均成功，未复现用户旧页面的首次错误。恢复缺陷用单测先红后绿和手机375／桌面1440浏览器的首次模块503注入单独验收。测试用独立 fixture，不向真实任务投递指令；本机联调入口为配置中的局域网 HTTPS `https://10.30.0.28:8484/?mode=session`，无运行层重启。


### 开发脚本source map与局域网首屏

Vite serve启用 `scripts/vite-external-sourcemaps.mjs`：已有transform map仍保留在Vite自身module graph，浏览器脚本引用同源`.map`，只有调试需要时读取；没有另建map正文缓存。未转换资源的fallback map继续使用原处理。生产构建不应用此插件。

当前契约显式固定安装的Vite **7.3.1**，更新Vite后须先验证真实`.js`/`.map`、`?import`与时间戳query、ETag 304、HEAD、HMR后map/source内容，以及文档连续性和React性能留存保护，再更新版本门。命令：`node --test scripts/vite-external-sourcemaps.test.mjs scripts/vite-document-continuity.test.mjs scripts/vite-react-cache.test.mjs`。不兼容版本/缺少module graph明确失败，不恢复自动整页刷新。减少传输量不能代替三页真实输入的两秒验收。

本期最小验证入口补齐 shared 的源码契约测试，并在 server/runtime 的 test glob 显式包含顶层 `src/*.test.ts`，防止 shell 不展开递归模式时漏掉只读适配通道测试。serve-only UI 基础组件直接使用已声明的 Radix tooltip/separator 包，保留实际组件语义而避免冷加载整个聚合入口；`scripts/vite-radix-imports.test.mjs`核对冷图、Tooltip函数身份与Separator标记。

## 存活 Codex 版本与已安装 CLI 不一致

安装CLI或构建成功不代表已存活原生进程已更新；健康200及旧运行层binaryState也不足以证明CLI版本一致。先通过实际原生initialize/userAgent和受控诊断确认，不能为升级隐式中断运行轮次。原服务缺少完整活动统计时必须保留unknown，并另行核对loaded线程、Goal、待交互、队列及确切自有子进程；共享daemon及其他工作树进程不在维护信号范围内。网关实例绑定在运行层更换后也须受控重建，不能用旧scope继续写。一次0.161 HTTP压缩失败→0.165 WebSocket恢复的完整窗口与证据见 [恢复验收](session-remote-compaction-recovery.md)。
