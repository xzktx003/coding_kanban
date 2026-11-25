# Codex 聊天实时活动行

对照 OpenAI VS Code 正式扩展 `26.1117.41037`。IDE 的活动行从 `local-conversation-turn-5f30c6c002d6.js` 进入 `timeline-activity-presentation-36431ad8bfff.js` 的 `Gj`、`Qj`、`Lj`，纯等待走同一轮次模块的 `Ud`。图标由 `core-actions-588c0866c54e.js` 选择，周期见 `5439bd6532ac.css`。对照使用 IDE 的实际调用路径。

| 状态 | 正文展示 |
| --- | --- |
| 等待轮次输出 | 1 秒后显示「正在思考」，再过 600 毫秒开始第一次 1 秒扫光 |
| 命令、读取、搜索及列目录 | 当前组最近一项进行中的工具决定文案和图标。命令单圈 1.66667 秒，读取 0.6 秒，搜索与列目录 1.2 秒。活动文字立即起扫，起扫间隔 4 秒 |
| 文案切换 | 只在当前扫光未完成时延后更新。工具间隙保留最后的文案与静态图标，无上一条时延迟 1 秒显示等待 |
| 审批或提问 | 以当前线程与轮次的原生请求为准。审批期间停播，等待回答显示专有提示，处理后恢复下一项实际状态 |
| 回复或结束 | 回复流接管已结束的工具段。轮次结束即切到完成摘要，已中断轮次的迟到事件不恢复动画 |

活动行采用看板图标、字体与主题。扫光和图标循环由可见的行本地驱动。文档隐藏、离开视口、会话模式隐藏或系统减少动态效果时停止动画。工具图标也响应浏览器失焦。状态与文案只取既有紧凑会话事件和待处理请求，输出详情仍通过显式展开读取。

## 复验

- 单测使用 `pnpm --filter web run test:session NativeActivityGroup WorkingIndicator TurnWorkHeader activityRows turnWork`。可控时钟覆盖等待、扫光切换、工具间隙、状态回执清理和隐藏后计时器释放。
- 用隔离 Vite 前端运行 `tests/e2e/session-codex-activity-motion.spec.ts`，通过浏览器原生 EventSource 注入夹具。前端绑定 `0.0.0.0`，设置 `PLAYWRIGHT_SKIP_WEBSERVER=1`、`PLAYWRIGHT_FRONTEND_PROTOCOL=http` 和 `PLAYWRIGHT_BASE_URL=http://<局域网 IP>:<隔离端口>`。桌面失焦需要完整 Chromium，可用 `pnpm exec playwright install chromium` 安装，或用 `CODEX_ACTIVITY_CHROMIUM` 指向本机已安装的完整 Chromium。测试覆盖 390、740、1440 CSS 像素，浏览器尺寸模拟用于响应式验收。
- 固定扩展的隔离 HTTPS Webview 对照直接运行发行 JS 和 CSS。实测纯等待扫光 1000 毫秒，命令动画 1666.67 毫秒，读取 600 毫秒，搜索与列目录 1200 毫秒。工具结束但轮次仍活跃时，保留最后的标签并停止图标动画。轮次结束后显示完成摘要。对照以合成工具事件驱动原组件。
- `70f274cd` 的隔离基线曾复现 MCP 结果无法展开和中间过程被覆盖。补齐 [MCP 按需详情](../../session-command-details.md#展开-mcp-工具调用) 和原生进展优先级后，手机与桌面均通过对应的 [活动组](../../../tests/e2e/session-codex-activity-groups.spec.ts) 和 [轮次摘要](../../../tests/e2e/session-turn-work.spec.ts) 回归。
- 2026-11-23 隔离 LAN HTTPS 回归通过。实际 Chromium 验证活动图标、切换与停止动画，也覆盖了按需工具详情、回复流、审批、断线恢复和短时自然回收。30 分钟内存长测本轮跳过。
