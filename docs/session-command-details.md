# 会话命令输出详情

会话模式的普通命令、读取文件、搜索和列目录均可展开查看命令输出。探索行保留原摘要与文件入口，右侧箭头独立展开输出；摘要不再附带「详情未加载」。展开时读取捕获的原 thread、turn、item，失败可手动重试。

聊天 SSE、只读历史继续使用 `view=chat`，命令输出仍在网关进入浏览器之前清空。展开详情是独立请求，不恢复工具正文轮询，也不把完整正文写入聊天 store、行缓存或持久存储。当前页面只协调一个进行中的读取；同一目标的多个展开行共用请求，其他目标显示繁忙并等待用户重试。读取完成后没有全局正文或 Promise 缓存。

固定接口为 `POST /api/session/api/codex/thread/item-detail`，请求恰好包含 `threadId`、`turnId`、`itemId`、`expectedType` 四个字段，禁止 query 和客户端指定路径、可执行文件、环境、RPC 方法。命令消费者只允许 `expectedType=commandExecution`，完整 JSON、外层与工具项身份、类型及字段校验通过后才显示内容。响应为 `no-store`。

网关与 TypeScript 运行层共用 `packages/session-runtime/src/codex/item-detail-channel.ts` 和独立 reader。正常应用网关使用自己的固定详情通道，按既有 `SESSION_DATA_HOME` 和 CLI 环境解析 provider 配置；不需要替换已运行的会话服务。运行层同样提供 `/api/codex/thread/item-detail`；无本地数据目录的测试网关可走原有流式代理。每个宿主进程只有一个 reader slot，直到其自有子进程真正退出才释放。reader 只发送 `initialize`、`initialized`、`thread/read`，不调用共享 Agent RPC，不 resume/start/subscribe，不触碰默认 CLI socket，不复制登录资料。

网关延迟导入详情通道；`SESSION_MODE_ENABLED=0` 时不导入默认运行层产物。显式使用已有 custom/legacy 运行服务、且默认详情产物不存在时，网关继续启动并使用固定只读代理，按原运行服务实际能力返回结果，不替换运行服务。其他导入错误仍使启动失败，不能吞掉真正的实现错误。后端单独执行 `pnpm --filter server build` 会先编译共享包和详情通道所属包；编译不替换存活的运行进程。运行包根出口只供依赖就绪检测定位清单，代码消费者使用 `@agent-orchestrator/session-runtime/item-detail` 子路径。

reader 使用有界增量 JSON token 选择器，非目标大正文不进入浏览器。初始化 10 秒、总计 120 秒、无原生进展 15 秒；下游背压期间不计作原生空闲。取消传到 reader，依次关闭 stdin、等待退出，必要时 TERM/KILL 仅终止自己的 reader。流式代理不聚合整份响应。

完整原生命令、ANSI 输出、复制控件只在可卸载的详情子组件中生成。收起、隐藏页面或工作模式、离开正文视口、切换身份、运行服务恢复或配对目标变化时立即清空本地 ref、取消未完成读取并卸载正文；普通聊天的 60 秒回收宽限期保持。重新出现时保留展开/阅读位置，但显示「加载详情」，只有新一次显式点击才读取。迟到结果不得复活旧正文。普通 SSE 重连打开与无关配对名称变化不清空已确认快照。

详情是只读原生快照，不改变聊天中的实时运行状态、审批、输入目标或草稿。原生仍在运行或未持久保存输出时会明确提示；不得把 null 输出解释为真实空输出。命令复制沿用既有 shell 包装规范化并保留完整正文，输出复制保留原始 ANSI 字符。输出大小没有新增截断上限，因此显式展开巨大项仍可能产生较大的浏览器绘制分配。

复制同时适配 HTTPS 与局域网 HTTP，使用原生两秒成功反馈与失败通知，同一控件只保留一个在途请求。收起后，即使浏览器剪贴板 Promise 长时间不返回，应用的回执闭包也不得继续持有正文或已卸载 React 视图；永久 `session-command-clipboard.spec.ts` 通过真实 V8 快照核对该边界。此短时显式 GC 验收与自然 GC 的长期 RSS 门槛分开记录，见 [后续对照](designs/session-render-alignment/session-polish-acceptance-20261016.md)。

最小验收：`ShellCommand.detail.test.tsx`、`CommandActionItem.details.test.tsx`、既有命令/活动组/可见性测试，运行层 `item-detail*.test.ts`，网关 `session-item-detail*.test.ts` 和 `session-mode.test.ts`，以及 `tests/e2e/session-command-details.spec.ts`。后者检查两个实际活动组调用链、四种动作、显式单次读取、ANSI、手机布局与手动重试；不是源码字符串扫描。真实原生持久化快照验收需另用隔离 HOME/CLI/data 和原生 reader，记录完整复制、无关正文裁剪、取消退出、JS 堆、backing storage 与 renderer RSS；合成持久化记录不冒充命令执行测试。

浏览器回归使用局域网 HTTPS 地址，并设置 `PLAYWRIGHT_SKIP_WEBSERVER=1`、`PLAYWRIGHT_BASE_URL` 和 `PLAYWRIGHT_FRONTEND_PROTOCOL=https`。必须同时运行 [会话内存防回归约定](session-memory-contract.md) 中的真实 HTTP/EventSource、idle、恢复、审批与消息回归，保留原断言和预算。验收记录另见 [本次报告](designs/session-render-alignment/command-details-acceptance-20261014.md)。

## 命令输出与聊天的滚动

用滚轮、键盘或触屏翻阅输出时，只要内层还能沿该方向滚动，聊天就继续跟随后续回复。设置 `overscroll-behavior-y: contain` 或 `none` 的区域在边缘仍保留滚动。可传递的手势在到达边缘后交给聊天正文，正文仍可向上阅读并返回最新。

对照官方扩展 `26.1117.41037` 的 `app-initial-83cfc9b74f22.js` 中 `Jdi` 和 `tfi`。隔离 Chromium 运行原滚动布局时，普通内层向上滚动和限制滚动传递的内层都保持跟随。倒序内层的偏移从 0 到 −56px 时，该版本把手势归给外层，追加 178px 正文后距底 178px。看板按倒序输出实际使用的负偏移范围判断归属。桌面鼠标、PageUp 和模拟手机触控均通过真实前端活动行、只读详情夹具和持续 EventSource 验收。 [浏览器回归](../tests/e2e/session-scroll-smoothness.spec.ts)

## 展开活动组中的文件 Diff

官方扩展 `26.1117.41037` 的 `timeline-activity-presentation-36431ad8bfff.js` 中，`KO` 在文件展开时按原会话和工具项读取详情。看板文件行沿用这项交互。点开已裁剪的文件时，发送原 `threadId`、`turnId`、`itemId` 和 `expectedType=fileChange`。返回后核对完整文件路径、操作类型和重命名目标，只把选中文件的补丁交给视图。保留了小 Diff 的文件可直接展开。

收起文件或外层活动组、切走会话和运行身份失效会取消读取并释放详情。恢复展开状态后，由用户点击「加载详情」才会读取。预览按现有的 100,000 字符显示预算绘制原行号和差异。超过预算时可复制完整补丁。 [活动组浏览器回归](../tests/e2e/session-codex-activity-groups.spec.ts)

## 展开 MCP 工具调用

MCP 行沿用官方工具行的折叠交互。对照已安装的 `openai.chatgpt 26.1117.41037` 中 `mcp-tool-item-content-3fa131ccb65d.js` 的 `Ia`，原包将摘要展开与详情内容分开，显式展开时可调用 `onExpand`，并把原始结果放在独立弹窗。运行中且尚无结果的普通调用在看板显示活动名称与已有进度。 [官方工具呈现对照](designs/session-render-alignment/tools-progress.md)

点开含裁剪标记的已结束调用时，使用同一只读接口和读取名额，传入原 `threadId`、`turnId`、`itemId` 及 `expectedType=mcpToolCall`。核对工具服务器与名称后，展示该次调用的参数、内容、结构化结果和原始输出入口。等待期间仍可查看已收到的有限参数和错误摘要。

详情正文仅由展开的行持有。收起行、收起外层活动组、离开会话或切换运行身份时取消读取并释放结果。展开状态可以恢复，此时用「加载详情」重新读取。实时状态和 MCP 应用入口继续由原会话呈现。浏览器回归用隔离的原生 `EventSource` 夹具及固定身份的模拟详情响应，覆盖手机触控、桌面键盘、失败重试和重新打开。 [MCP 详情回归](../tests/e2e/session-mcp-tool-detail.spec.ts)

2026-11-23 使用绑定 `0.0.0.0` 的隔离前端，以 LAN HTTPS 验收 MCP、混合活动组、命令详情、轮次摘要和活动动画。实际浏览器视口覆盖 390、740 和 1440 像素。HTTP 网关投影回归送入 100,669,814 字节，浏览器收到 6,178 个 SSE 数据字符，保留审批及最终回复。空闲回归覆盖默认保温、显式保温和关停保温，按自然回收记录 JS 堆与全部 renderer RSS。默认保温的 120 秒样本为 29.3 MiB 和 212.7 MiB，只读恢复样本为 59.7 MiB 和 324.1 MiB。本轮运行短时隔离验收，长期内存仍按独立的 30 分钟关卡衡量。 [内存验收方法](session-memory-contract.md)
