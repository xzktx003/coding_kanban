# Kanban 任务完成飞书通知与回复续跑

已配置个人模板并开启私聊回复控制时，新 Codex 完成通知提供「快捷回复」按钮，锁定该通知的原 thread 并打开模板选择面板。该按钮只传固定动作名，沿用消息绑定和原文字队列；Claude 通知仍提供只读完整记录入口。另有可选底部菜单先选择目标，详见 [个人快捷回复](feishu-quick-replies.md)。

## 完成结果附带用户问题

Codex 结构化完成通知在首张结果卡片中增加「你的问题」。短问题直接展示；超过 500 字符（或配置分片上限更小）的长问题显示摘要，完整问题在回复之后的折叠卡片中分片发送，点击标题即可展开。所有分片仍可回复到原 Codex 会话。问题按文本展示并沿用控制字符清理和工作目录脱敏，避免其中的飞书标签意外触发 @；回复沿用 Markdown，公式保留源码。附带问题时，分片字符上限最多取 4000，为 Unicode 内容和卡片元数据预留空间。

问题来源与该次 `task_complete` 绑定，不读取任意 `input-messages` 或拿终端摘要替代。Goal 自动续轮跳过内部提示并回溯真实用户输入；若有界记录窗口内无法可靠找到来源，省略问题，不猜测或阻塞结果通知。现有凭证与开关不变，无需增加飞书权限或修改 Codex/Hermes；用户问题也会传入已配置的飞书接收目标，请留意其中的敏感内容。

## 目标与边界

飞书通知由 Coding Kanban 后端统一触发。只要会话已经出现在看板中，按钮开启前已经运行的 Codex，以及之后启动的 Codex、Claude、Copilot、OpenCode 或 shell 会话，都会在新的完成边沿出现时发送提醒；不要求重启 Agent，也不要求浏览器页面保持打开。

```text
AgentSessionRegistry
  -> Codex 最终 task_complete，或其他会话 running → idle / exited / detached
  -> AgentCompletionFeishuNotifier
  -> scripts/codex-feishu-notify.mjs --kanban
  -> lark-cli im +messages-send --msg-type interactive --as bot
  -> 飞书群聊或用户（Card 2.0，并记录发出消息 message_id）

点击通知卡片的「查看完整记录」
  -> card.action.trigger
  -> message_id 精确反查看板 sessionId 与 Codex thread
  -> 飞书会话工作区记录卡片（分页 / 完整 Markdown 导出）

私聊用户回复某条通知
  -> lark-cli event consume im.message.receive_v1 --as bot
  -> reply_to/root_id 精确反查看板 sessionId 与原 Codex thread
  -> 确认在线、可控终端与卡片绑定的 thread
  -> codex queue --thread <原 thread> --message <回复>
```

后端启动时把重启前持久化的会话状态作为基线：原本已经空闲或退出的 managed 会话在恢复期间即使短暂出现 `running`，也不会被误当成新任务并补发；重启前确实仍在运行的会话保持已武装，恢复后进入完成态时会正常发送。关闭按钮期间不发送，重新开启后只处理新的完成边沿。

完成判断对 Codex 使用本机或 SSH rollout 中的原生 `task_complete`，PTY/tmux 输出只负责触发探测；Codex、已有 session ID 和本地 tmux 中常见的 `node` 包装会话不会把终端空闲直接当作完成。明确的其他 Agent 仍复用看板状态边沿。该机制能覆盖没有加载 Codex 原生 hook 的运行中进程；未登记到看板的独立终端进程不在覆盖范围内。

发送内容包括：

- Agent 类型和看板会话名。
- 工作目录的最后一级项目名，不发送完整机器路径。
- Codex 最终 turn 的完整结构化输出；Codex 记录尚未创建、读取为空或失败时保持等待，明确的其他 Agent 使用有界终端摘要。

用户原始 prompt 不会被转发。摘要会移除 ANSI 和控制字符，但仍可能包含 Agent 输出中的业务信息；目标群或用户应按信息敏感级别选择。

## 前置条件

### 公式源码

完成通知不再识别、排版或上传公式图片。`$...$`、`$$...$$`、`\(...\)`、`\[...\]` 等内容与其他 Markdown 一样保留源码发送，因此公式可以直接复制，也不需要 Chromium 或图片上传权限。该调整不改变任务完成判定、通知开关、消息幂等键或私聊回复绑定；历史卡片不会自动重绘。

完成通知卡片使用 Card 2.0 `fill` 宽度，随飞书当前会话的可用内容区域自适应。桌面端放大会话窗口时卡片可以同步变宽，移动端则填充设备可用宽度；卡片中的 `tiny` 操作按钮仍保持小尺寸。每个引用文件各占一行「查看 文件名」按钮；最底部一行只放「快捷回复」和「查看完整记录」，两按钮固定同行。没有引用文件时只显示底部操作行。历史卡片保留发送时的宽度和按钮布局，不会自动切换。

### 基础发送条件

1. 本机 PATH 中可执行 `node` 和 `lark-cli`。
2. `lark-cli` 已完成应用配置；首次使用时运行 `lark-cli config init --new`。
3. 飞书应用已启用机器人能力和 `im:message:send_as_bot` 权限。
4. 群聊通知时，机器人已经加入目标群；私聊通知时，机器人与目标用户已有可发送关系。
5. Coding Kanban 后端保持运行并能观察目标会话。

如果还要使用“飞书回复继续执行”，必须使用私聊目标，并额外完成：

1. 为机器人应用开通 `im:message.p2p_msg:readonly` 权限；如果要从回复中下载图片，还需开通 `im:message:readonly`。
2. 在飞书开放平台为应用订阅 `im.message.receive_v1` 事件，并使用长连接接收事件。
3. `.env` 只配置 `FEISHU_NOTIFY_USER_ID=ou_xxx`；群聊目标不能开启回复控制。

凭证由 `lark-cli` 自己管理。不要把 App Secret、access token 或 webhook secret 写入仓库 `.env.example`、Codex 配置或脚本参数。

## 配置通知目标

复制 `.env.example` 为被 Git 忽略的 `.env`，然后只配置一个目标：

```dotenv
# 群聊，chat_id 以 oc_ 开头
FEISHU_NOTIFY_CHAT_ID=oc_xxx

# 或者私聊，用户 open_id 以 ou_ 开头
# FEISHU_NOTIFY_USER_ID=ou_xxx

FEISHU_NOTIFY_MESSAGE_CHUNK_CHARS=12000
FEISHU_NOTIFY_TIMEOUT_MS=10000
FEISHU_NOTIFY_MAX_ATTEMPTS=2
```

`FEISHU_NOTIFY_CHAT_ID` 和 `FEISHU_NOTIFY_USER_ID` 必须且只能配置一个。脚本会校验 ID 形状，避免把目标值解释成额外命令参数。

配置边界：

- `FEISHU_NOTIFY_HTTPS_PROXY`：主机无法直连飞书时，在私有 `.env` 中填入 HTTP(S) 代理 URL。仅通知发送器启动的 `lark-cli` 使用此代理，覆盖该子进程继承的 HTTPS 代理环境变量。
- `FEISHU_NOTIFY_MESSAGE_CHUNK_CHARS`：1000–30000，默认 12000；控制完整最后输出的单张卡片分片大小，不截断正文。
- `FEISHU_NOTIFY_TIMEOUT_MS`：1000–30000，默认 10000。
- `FEISHU_NOTIFY_MAX_ATTEMPTS`：1–3，默认 2。

## 从看板开启或关闭

启动后端后，在电脑端看板打开：

```text
设置 → 飞书通知 → 飞书通知：开 / 关
```

前端通过 `GET /api/settings/feishu-notifications` 读取状态，并通过 `PUT /api/settings/feishu-notifications` 提交 `enabled` 或 `replyEnabled` 布尔值。后端响应只包含：

- `enabled`：共享开关是否开启。
- `configured`：本地环境中是否恰好存在一个合法目标。
- `destinationType`：`user`、`chat` 或 `null`。
- `replyEnabled`：是否允许受信任私聊用户回复通知并继续对应 Codex。
- `replyConfigured`：当前配置是否满足回复控制要求；只有合法私聊用户目标为 `true`。

接口不会返回接收者 ID、App Secret、Token 或 `lark-cli` 登录态。接收者缺失、格式无效或同时配置群聊与用户时，界面会禁用开关；修改 `.env` 后需要重启 Coding Kanban 后端重新读取配置。

两个开关互相独立。“任务完成通知”可以单独开启；“飞书回复继续执行”默认关闭，且只在私聊目标配置正确时允许开启。开关写入被 Git 忽略的 `.dev-runtime/feishu-notification-settings.json`，文件权限限制为当前用户，只包含版本、`kanban` 发送模式、布尔值和更新时间。后端启动会保留旧通知开关值、把旧版 hook 模式迁移成 Kanban 后端模式，并把新增的回复开关初始化为关闭。

## 与 Codex 原生 notify 的关系

Codex 官方的 `notify` 配置会在支持的事件（当前为 `agent-turn-complete`）上调用外部程序，适合 webhook 或桌面通知，参见 [OpenAI Codex 高级配置文档](https://developers.openai.com/codex/config-advanced#notifications)。但它不能由看板按钮动态注入到已经运行且没有加载该配置的 Codex 进程。

新安装不需要再为 Kanban 飞书提醒配置用户级 Codex `notify`。旧安装可以暂时保留原配置：后端启动后会把本地状态标记为 `deliveryMode=kanban`；运行中的旧 Codex 即使继续调用 `scripts/codex-feishu-notify.mjs`，脚本也会在启动 `lark-cli` 前静默跳过，由后端发送唯一一条消息。

## 通知正文

Codex 会话输出变化后，后端会先从当前看板会话定位真实 Codex session，再防抖读取结构化 JSONL 尾部的原生 `task_complete` 事件。本地 tmux 会枚举同一 session 下的全部 pane，沿每个 pane 的进程树定位其顶层 Codex thread，并按 thread 独立维护完成游标；因此一个 tmux 窗口左右/上下分屏运行多个 Codex 时，每个分屏完成都能通知，不需要先把它切成活动 pane。初次看到的旧事件只建立基线；新的最终 `turn_id` 各自触发一次通知，并直接使用该事件的完整 `last_agent_message`。Goal 模式会在一次 `task_complete` 后立即自动创建带 `goal.internal_context` 的下一轮，此类完成只表示内部阶段结束，通知器会等待续跑而不发送；直到没有 Goal 内部续轮的最终 `task_complete` 才通知。若已经出现下一轮开始事件、但下一轮来源元数据尚未写入，探测会先延迟判断，避免在 JSONL 写入竞态窗口误发。

因此 Codex 回复后即使在终端 15 秒空闲阈值内继续人工提问，两个独立 turn 也不会被合并或漏报；人工发起的新一轮不会把上一轮误判为 Goal 内部续跑。随后卡片进入 idle 时会按同一 `turn_id` 去重。即使卡片暂时标记为 `node`，只要它是本机受管 tmux，也会先等待并定位实际 Codex 对话：首轮提交前没有 session、只编辑提示词、读取不到新完成记录或解析暂时失败时都不发送。已成功定位的本机 session 路径会短期缓存，未定位结果不缓存，以便首轮任务开始后立即重试；远端读取使用有界尾部窗口。只有明确的其他 Agent 才回退到卡片摘要或终端预览。

Claude 使用独立的 `~/.claude/projects` JSONL 适配器，不套用 Codex `task_complete` 格式。后端只把有非空文本、明确结束原因且不包含待执行工具调用的 assistant 记录作为完成点；thinking、sidechain 和工具调用不会单独触发通知，首次观察到的旧记录只建立基线。新完成卡片保留精确 Claude transcript UUID，支持本机或 SSH 记录读取，并显示只读的「查看完整记录」入口；Claude UUID 单独保存在 transcript 身份字段中，不进入 Codex 回复 thread 或队列路径。

发送使用 `lark-cli im +messages-send --msg-type interactive --content` 构造飞书 Card 2.0：绿色 header 表达完成状态，标题正下方以 `项目：xxx　会话：xxx` 的单行纯文本副标题展示上下文，不再在正文重复创建项目/会话信息块；默认展开的折叠面板直接展示完整最后输出。Agent 正文使用 Card 2.0 的 `markdown` 组件，按飞书支持的 Markdown 语法展示标题、加粗、列表、代码块和链接；正文中的飞书 at/person 标签转义以避免意外提醒或无效人员 ID，ANSI 转义、不可见控制字符和完整工作目录会被清理。正文超过 `FEISHU_NOTIFY_MESSAGE_CHUNK_CHARS` 时优先按换行（超长单行按 Unicode 字符边界）拆成多张“完整输出（序号/总数）”卡片，跨片代码块会在片尾补齐围栏、下一片恢复语言标记；围栏可能带来少量额外字符。每张使用独立且稳定的幂等键，因此不会为了满足单条消息大小而截断最后输出。

当后端已从结构化记录确认精确 Codex thread 或 Claude transcript UUID 时，每张通知分片底部都会附带一个 `tiny` 尺寸的「查看完整记录」按钮。按钮回调只包含固定动作名，不包含 session ID、thread ID、transcript UUID、工作目录或主机；后端根据被点击卡片的 `message_id` 读取本地短期绑定，校验配置用户和私聊，再确认该目标仍匹配对应看板会话。Codex 会确认原 thread 仍属于 tmux pane；Claude 会确认原 transcript UUID 仍是该会话当前记录。校验通过后直接发送只读会话记录卡片，可查看最近公开对话、继续翻页或导出完整 Markdown；切换活动 pane 不会改变目标。Claude 的 thinking、sidechain 与工具调用不会出现在记录卡片正文。该入口是只读的：飞书通知已配置并开启即可使用，不要求打开“飞书回复继续执行”。会话已经切换、离线、绑定缺失或原对话已关闭时拒绝打开并发送说明；无法确认精确记录身份的降级通知不显示该按钮。回调同时接受 `action_value` 为 JSON 字符串或对象。该入口复用现有 `card.action.trigger` 长连接，不需要新增飞书权限。

本机 Codex 完成回复中的明确 Markdown 文件或图片链接还会经过安全解析：当前项目目录内的普通文件仍改成代码样式相对路径。会话目录位于用户主目录内时，主目录下真实存在的普通文件也可以生成入口，并保存绝对路径；会话不在主目录内时，只接受会话父目录中的普通文件。首张结果卡片最多追加 5 个 `tiny`「查看 文件名:行号」按钮。HTTP(S) 链接、代码围栏内示例、可信范围外路径、目录、符号链接、隐藏文件、凭证类文件和 SSH 会话均不建立入口。私聊中的 PNG、JPEG、WebP、GIF 引用会在发送前再次校验项目边界、非符号链接、扩展名、真实文件签名和 10 MB 上限；验证通过后用机器人身份上传为飞书消息图片，并在 Card 2.0 `img` 组件中直接展示、支持点按放大。上传失败时只省略内嵌图片，原通知及文件查看按钮继续发送。按钮回调只携带引用序号，真实相对路径或绝对路径随通知绑定保存在本机；点击后再次校验配置用户、私聊、消息绑定、精确 thread、工作目录和文件边界。绝对路径按绑定原样读取，不会拼回会话目录。文本文件通过会话工作区预览，无法预览的文件提供受限下载。目录外文件只提供下载或只读预览，不提供编辑和目录浏览。该能力不创建公网或内网 HTTP 文件 URL，手机无需直连 Kanban。

开启此功能意味着最后一条 Codex assistant 输出会被发送给 `.env` 中配置的飞书接收者。该正文可能包含代码、日志或任务上下文，配置私聊/群聊目标前应确认接收范围；用户提示、私钥内容、Token 和完整工作目录不会由通知器主动附加。

## 从飞书回复继续执行

另提供独立的机器人固定菜单 [Codex 对话控制面板](feishu-codex-control-panel.md)，可选择其他会话发送指令；它不会改变下述通知卡片回复规则。

开启“飞书回复继续执行”后，机器人通过 `lark-cli` 长连接监听私聊消息。用户可以使用飞书的“回复”动作回复某一条 Coding Kanban 完成通知，也可以继续回复一条已经成功送入 Codex 的用户回复；普通 `text` 与飞书已解码为可读文本的富文本 `post` 回复都复用同一套内容清洗后提交。单张 `image` 回复会按该消息的 `message_id + image_key` 以 bot 身份下载到系统临时目录，确认文件不超过 10 MB 且真实文件头属于 PNG、JPEG 或 WebP 后，复用现有本机/SSH Codex 图片投递链路，并附带“请查看这张从飞书回复发送的图片。”说明。下载文件读取后立即清理；若目标 Codex CLI 不接受原生图片附件，仍沿用既有可信路径回退与最多 24 小时清理策略。每条可执行回复必须同时带有合法 `reply_to` 和 `root_id`，并由仍有本地绑定的 `root_id` 锚定原通知；直接父消息存在继承绑定时，其会话必须与根绑定一致，双方都记录了精确 Codex thread 时也必须一致，父绑定缺失 thread 时仍保留根绑定的精确目标。直接父消息尚无绑定时才回退根绑定，以兼容升级前已形成的回复链；不会查询历史消息或猜测目标。普通新消息即使被适配层错误附带旧 `reply_to`，只要没有对应回复根就会被忽略；群聊、其他用户、多图或其他文件类型，以及无法映射的历史回复同样不会执行。若一次完整输出被拆成多条，每一片都绑定到同一个看板会话，回复任意一片均可继续该会话。

后端仅保存通知卡片和成功投递回复的 `message_id`、`chat_id`、看板 `sessionId`、完成标识和时间，不保存通知正文或用户回复文本。Codex 队列确认接收后，该条用户回复会原子继承原消息绑定并同时记入事件去重信息，因此后续回复它仍会路由到同一对话；投递失败则两者都不写入。状态保存在被 Git 忽略的 `.dev-runtime/feishu-reply-bindings.json`，文件权限限制为当前用户；绑定默认保留 30 天并限制总量。相同飞书事件重复投递只会处理一次。

回复写入前会再次校验：

- 发送者必须与本地 `FEISHU_NOTIFY_USER_ID` 完全一致，且消息来自对应私聊。
- 消息必须同时携带合法 `reply_to` 和 `root_id`；`root_id` 必须精确指向本次 Kanban 实例的有效本地通知绑定，父绑定存在时还必须与根绑定指向同一看板会话和 Codex thread。
- 目标会话必须仍在线、可输入且实际是 Codex；已退出、已脱离、只读观察或不可控会话拒绝写入。
- 普通文本与富文本 `post` 的可读文本最多 8000 个 Unicode 字符；NUL、ESC 和其他危险控制字符会被拒绝。
- 图片事件必须只包含一个合法飞书 `image_key`，下载资源必须与事件 `message_id` 匹配，且真实内容是最大 10 MB 的 PNG、JPEG 或 WebP；临时文件无论成功或失败都会清理。
- 回复通过 Codex 原生 `codex queue --thread <真实会话ID> --message <完整正文>` 提交。精确通知绑定会枚举本地 tmux 的全部 pane，确认原始 thread 仍存在后直接投递到它，不受当前活动 pane 影响；没有精确 thread 的旧绑定才回退活动 pane 定位。SSH 在目标主机执行。目标主机需要支持 `codex queue`；定位失败或队列命令失败会记录错误，不回退模拟键盘，也不自动重复发送。
- `delivered` 表示 Codex 原生队列已接受消息，不表示任务执行完毕；运行中的会话由 Codex 排队处理。只有队列命令成功才原子保存已处理事件 ID 和回复链绑定。日志记录消息 ID 和处理结果，不记录回复正文。
- `/goal ...` 与多行回复作为完整消息正文交给 Codex，不操作 TUI 的斜杠菜单；是否启用原生 Goal 状态取决于 Codex 对指示的处理。不能把消息送达等同于已切换 Goal 模式。

接收链路不开放公网 webhook，不修改 Codex 或 Hermes 源码，也不把个人 open_id 返回前端。关闭回复开关后，后端会停止事件消费进程；重新开启时自动恢复监听。

## 验证

先验证命令形状而不发送消息：

```bash
lark-cli im +messages-send \
  --as bot \
  --chat-id oc_xxx \
  --msg-type interactive \
  --content '{"schema":"2.0","header":{"title":{"tag":"plain_text","content":"Coding Kanban 测试"},"template":"green"},"body":{"elements":[{"tag":"div","text":{"tag":"plain_text","content":"任务完成卡片 dry run"}}]}}' \
  --idempotency-key kanban-notify-dry-run \
  --dry-run
```

然后运行定向测试：

```bash
pnpm --filter server exec tsx --test \
  src/services/agent-completion-feishu-notifier.test.ts \
  src/services/codex-completion-content-resolver.test.ts \
  src/services/codex-transcript-service.test.ts \
  src/services/feishu-notification-settings-service.test.ts \
  src/services/feishu-reply-binding-store.test.ts \
  src/services/feishu-image-resource-service.test.ts \
  src/services/feishu-reply-command-service.test.ts \
  src/services/feishu-reply-event-listener.test.ts
node --test scripts/codex-feishu-notify.test.mjs
```

端到端验收时，可以先开启开关，再让看板中一个已经运行的任务完成。飞书写操作必须使用已确认的接收方、消息内容和 bot 身份，不要向未知群聊或用户试发。

## 可靠性与错误处理

- 每次注册表快照先更新本地基线，再异步发送；重复空闲快照不会重复提醒，重启恢复的旧空闲会话不会形成通知风暴。
- 幂等键优先使用真实 Codex threadId、完成轮次 ID 和正文分片序号；会话模式与终端历史观察到同一轮时共享同一组发送结果，同一分片重试保持不变，已成功分片不会重复发送。
- 网络或进程类失败按 250ms 指数退避重试，认证、配置、权限、校验错误和高风险确认门禁不会盲目重试。
- 后端使用固定 Node 可执行文件和参数数组启动桥接脚本；桥接脚本以固定 `lark-cli` 参数数组发送，整个链路不经过 shell。
- 看板开关关闭时不会创建发送子进程；原生 hook 在 Kanban 接管模式下也会在启动 `lark-cli` 前短路。
- Goal 模式内部续跑不会创建发送子进程；下一轮来源尚不完整时先延迟判断，不使用半写入记录猜测任务已经结束。
- Codex 候选在 session 尚未创建、没有新的 `task_complete` 或结构化解析失败时不创建发送子进程；未定位结果不做负缓存，后续输出变化会立即重新定位。
- 回复监听仅在私聊目标有效且独立回复开关开启时启动；事件字段采用白名单校验，终端输入复用现有统一输入服务。
- 只把 `lark-cli` JSON 信封中的 `ok: true` 视为成功。
- 发送失败写入 Kanban 后端日志，不会改变任务状态或伪造成功；当前没有持久化 outbox，机器断电或后端被强制终止时不保证补发。

## 会话模式 Codex 完成通知

原生会话模式现已接入同一飞书开关和发送器，每轮 Codex 成功完成分别发送最终回复，独立于浏览器。终端通知仍沿用注册表/rollout 判断；原生会话走后台完成事件与持久 outbox，不伪造终端 session，也不显示依赖终端注册表的回复或记录按钮。设置与验收见 [会话模式通知](session-codex-feishu-notifications.md)。

### 卡片回复与终端进程标签

终端发现时的 `agentKind` 是 shell/进程标签，可能在 Codex 启动后仍为 `bash`。带有明确 `codexThreadId` 的本地 tmux 卡片回复使用实际窗格进程枚举校验 thread 是否仍属于该终端，再投递到卡片绑定的原生 Codex queue；不要求目标窗格当前被选中，也不依赖记录中的旧窗格编号。没有实时成员校验能力时不能仅凭缓存 ID 放行；未绑定卡片仍遵守原有 Codex 候选检查。连接、控制权限、文本校验和成功后幂等规则保持生效。

若严格窗格枚举找不到卡片绑定的 thread，回复链可再次使用完成观察的只读启动关联，仅在同一存活本机 tmux Codex 进程与原始创建时间得到唯一匹配、且结果**恰好等于卡片绑定 ID**时，向该 ID 的原生 queue 投递文字或图片。此例外只用于已验证私聊通知的精确绑定；普通终端输入、审批、会话登记和未绑定消息仍走严格定位。任何失联、只读、旧卡片 ID 不匹配或启动关联有歧义的情况保持拒绝；成功入队后才记回复幂等。

## 终端无常驻记录句柄时的完成检测（2026-10-12）

`xh2modelzoo` 的本地 tmux 窗格有存活的 Codex 子进程，但没有常驻 rollout 句柄、没有匹配的 shell snapshot，也没有 `resume <id>` 参数。同工作目录存在多条历史时，原定位器返回空，完成观察便取不到原生 `task_complete`。飞书开关、目标配置和终端连接正常不能证明完成检测正常。

完成观察现在以 `resolveTmuxPanes(..., {readOnlyCompletion: true})` 请求专用的只读恢复：读取 `session_meta.payload.timestamp` 的原始创建时间，与当前 Codex 进程启动时间关联；工作目录一致、非子 Agent、启动窗口内仅有一个线程才采用。时钟精度保留 1 秒前缘容差、沿用 2 分钟启动窗口；候选冲突、明确 resume/fork 启动、非 Codex 窗格或缺失原始时间都不使用这一关联。外层记录时间和文件 mtime 可能被重写，不能替代原始创建时间。

无会话 ID 的 `codex resume` / `codex --resume` 会改写已有 rollout，原始创建时间早于本次进程，所以上面的启动关联仍然拒绝它。完成观察在 shell snapshot 之后、历史 ID 和启动关联之前另做只读匹配：同一工作目录里恰有一份非子 Agent rollout 的 mtime 不早于该进程启动前 1 秒，才把它当作这次恢复的线程。其他交互式 Codex 正在显式 resume 或打开的线程，以及由其他存活的非 resume 进程在其启动窗口内创建的线程，都会排除。共享的 `codex app-server` 会长期打开大量 rollout，这些句柄不算竞争会话。同一目录的多个无 ID resume 按启动时间分成互不重叠的窗口。没有候选或多于一个候选时仍不定位。该匹配不用于普通输入和审批，也不改变带明确会话 ID 的 resume 或 fork。

启动关联本身不改变普通定位、输入和审批。它只在唯一匹配时更新卡片登记的 `agentSessionId`，让完整记录和任务摘要留在这次新开的 Codex 上，避免句柄关闭后又回到更早的登记。卡片回复必须额外通过私聊用户、原消息绑定、当前终端可控性及原生 queue 的精确线程校验；进程内另开会话、使用会话选择器恢复历史等仍需原来的实时身份线索，不保证通过创建时间确定其当前输入目标。

终端卡片的「完整记录」复用这一关联：`resolveActiveCodexSessionId(..., {historyOnly: true})` 在严格定位无结果时，先匹配本次非 resume 进程启动窗口内唯一创建的 thread，并且先于 shell snapshot 和仍被打开的旧 rollout。匹配不到时，不再使用本次进程启动前的已登记历史、启动时的 shell snapshot 或仍打开的旧 rollout；`codex resume` 没有新 thread 时才保留目录一致的原登记。本地 tmux 的 Codex 卡片每 5 秒按同样规则重绑。多个候选、resume/fork、当前不是 Codex 或元数据缺失时不按目录猜测最近记录。这仍不能证明进程内切换后的输入目标。

新的输出／状态变化后，如果暂时定位不到完成、结构化读取报错或发送失败，通知器按既有 2 秒间隔最多恢复探测 3 次；同一轮多窗格失败只消耗一轮预算。成功回执与已观察的完成 ID 分开，失败仍可重试，成功后同 turn 不重复发送。新的真实输出重置预算；删除会话、关闭通知器清理计时器和状态。启动时的空结果／异常基线不后台补历史，`shouldNotify:false` 与内部续跑规则保持。终端通知仍不提供持久 outbox 保证。

验证使用隔离 proc/session 文件和模拟发送器，覆盖从定位、原生 transcript、完成观察到发送及去重的完整链路。现场只读检查已能定位到该终端的启动线程，并读到带真实 thread/turn ID 的最新可通知完成结果，登记记录写入次数为零；没有向用户 Codex 投递测试任务，也没有手工发送飞书卡片。回归入口：`codex-session-locator.test.ts`、`codex-completion-content-resolver.test.ts`、`agent-completion-feishu-notifier.test.ts`、`terminal-codex-completion.integration.test.ts`。

本轮验收：`pnpm check` 通过，后端全量 815 项通过、1 项跳过（含隔离完整链路）；只读现场检查的飞书设置为 configured/enabled，真实 tmux 原 Codex 进程保持存活。发送阶段用模拟回执验证，不把它写成已取得新一轮真实飞书回执。
