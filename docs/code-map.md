# Slack Sidebar 代码导读

两个 Bot 都加入了同一个 Slack 频道，其中一个被提及，谁会收到通知？

同一宿主内，轮询器把同一工作区、同一频道的拉取请求合并，消息只缓存一份。每个 Slack 身份分别维护自己的监听范围、未读数、扫描进度和投递记录。按默认提及规则，只有被提及的 Bot 对应的 Agent 收到通知。要向 Slack 回帖，还需要单独调用发送工具。

## 先找运行入口

| 要追踪的行为 | 从这里开始 | 下一步 |
| --- | --- | --- |
| 增改技能、检查模型工具覆盖率 | [共用技能](../skills/) 和 [技能清单](../src/shared/skills.mjs) | [覆盖检查](../scripts/check-skills.mjs) 读取各宿主 MCP 工具，见[技能维护说明](./plugin-architecture.md#维护共用技能) |
| 打开侧栏、调用工具 | [mcp-server.mjs](../src/server/mcp-server.mjs) 按顺序加载[资源](../src/server/resources.mjs)和 [tools/](../src/server/tools/) 下的 8 个领域模块，再启动 stdio 和轮询器 | 工具通过 [register-tool.mjs](../src/server/register-tool.mjs) 的 `registerTool` 注册。`open_slack_sidebar` 在 [tools/sidebar.mjs](../src/server/tools/sidebar.mjs)，面板初始状态由 [state.mjs](../src/server/state.mjs) 的 `buildUiState` 组装 |
| 面板协议 | [panel.mjs](../src/protocol/panel.mjs) | 用 zod 定义服务端返回给面板的每个字段。`npm run gen:protocol` 据此和服务端的 `tools/list` 生成 [protocol.d.ts](../src/client/protocol.d.ts)，两个面板的类型都从这里来。[panel-client.ts](../src/client/panel-client.ts) 提供带类型的调用签名和共用的辅助函数，构建时复制进 Claude 包给原生面板用。测试设置 `SLACK_SIDEBAR_CHECK_PROTOCOL=1`，`registerTool` 会严格校验每个面板结果，多出或写错的字段都会让测试失败 |
| 渲染侧栏、响应交互 | [main.tsx](../src/ui/main.tsx) → [App.tsx](../src/ui/App.tsx) | `callAppTool` 发请求，`mergePayload` 合并返回值，字段类型见 [types.ts](../src/ui/types.ts)，由面板协议推导 |
| Claude Code 原生面板 | [pane.tsx](../plugins/claude/slack-sidebar/hooks/pane.tsx) 的 `register` | `session.start` 读绑定，`callTool` 经子进程调用 `app_*`，`applyPayload` 写入 `view` 状态，`ui.render` 画状态栏（`AbovePrompt`）和面板（`Pane`） |
| 同步消息、唤醒 Agent | [realtime-sidecar.mjs](../src/sidecar/realtime-sidecar.mjs) 的 `startRealtimePoller` | `pollTick` → `evaluateAndEnqueueIdentityInbox` → `dispatchOfflineInboxItems` |
| 诊断、绑定、后台进程 | [CLI](../src/cli/index.mjs) 的 `main` | `cmdDoctor`、`cmdIdentity`、`cmdDaemon` |
| 接入宿主、投递到会话 | [hosts/index.mjs](../src/hosts/index.mjs) | [registry.mjs](../src/hosts/registry.mjs) 的 `getHostProfile` 取宿主档案。档案声明会话来源、轮询方式、系统浏览器、绑定说明、CLI 位置、投递选项和投递命令 |

MCP Server 通过标准输入输出与宿主通信。当前注册了 16 个模型工具（`open_slack_sidebar` 和 15 个 `slack_*`）以及 32 个仅供侧栏调用的通用 `app_*` 工具。`codex`、`claude-code` 和 `all` 模式另有一个侧栏专用的 `app_open_external_url`。另有一个 UI 资源、两个固定的 `slack://` 资源和两个带参数的资源模板。核对接口时以 `registerTool` 和 `server.registerResource` 为准。

### 谁负责轮询

每个宿主在自己的档案里用 `pollMode` 声明轮询方式，`SLACK_SIDEBAR_POLL_MODE` 可以覆盖它。

| 宿主 | 默认启动方式 | 侧栏离线后的投递方式 |
| --- | --- | --- |
| [Antigravity](../src/hosts/antigravity.mjs) | [mcp_config.json](../mcp_config.json) 指定 `external`，由 [sidecar.json](../sidecars/realtime/sidecar.json) 启动独立进程 | `agentapi send-message`，依赖已绑定的对话 ID |
| [Claude Code](../src/hosts/claude-code.mjs) | `embedded`，MCP Server 内启动轮询器 | 会话已绑定时由原生面板认领，作为一轮新对话送入。会话关闭后用 `claude -p --resume`，可从返回的 JSON 记录会话 ID |
| [ChatGPT 桌面版 / Codex](../src/hosts/codex.mjs) | `managed`，桌面服务存活期间共享一个独立进程 | `codex exec --json resume` 使用绑定线程的工作目录。已有进程占用线程时通过 [Codex 队列](../src/hosts/codex-thread.mjs) 投递并核对回执 |

三种启动方式共用 `startRealtimePoller`。同一运行目录通过 `sidecar.lock` 协调轮询进程。后台投递给宿主 CLI 时，`dispatchToHostTarget` 给子进程设置 `SLACK_SIDEBAR_DISPATCH=1` 及 `SLACK_SIDEBAR_POLL_MODE=disabled`，避免嵌套启动轮询器。

## 三端插件入口

[本地插件市场](../.agents/plugins/marketplace.json) 指向 [Slack Sidebar 插件包](../plugins/slack-sidebar/plugin.json)。[构建脚本](../scripts/build-plugin.mjs) 打包 MCP 服务与监听进程，复制同一份 UI 和图标。安装后由 [mcp.json](../plugins/slack-sidebar/mcp.json) 启动服务。[Claude 插件市场](../plugins/claude/.claude-plugin/marketplace.json) 从 `plugins/claude/slack-sidebar` 加载插件，通过 [.mcp.json](../plugins/claude/slack-sidebar/.mcp.json) 启动同一份服务。根目录的 `plugin.json` 与 `mcp_config.json` 连同原生 Sidecar 和规则一起打包到 `plugins/antigravity/slack-sidebar`。

Claude Code 的界面是插件自带的[原生面板](../plugins/claude/slack-sidebar/hooks/pane.tsx)，由 [hooks.json](../plugins/claude/slack-sidebar/hooks/hooks.json) 加载。输入框上方的状态栏显示绑定状态，右侧图标打开或收起面板。快捷入口 `/slack-sidebar:slack-sidebar` 即共享的 [slack-sidebar 技能](../skills/slack-sidebar/SKILL.md)。它的 `allowed-tools` 预先允许 Claude 插件的 `open_slack_sidebar`，面板的 `tool.call` 钩子在这个工具返回后打开面板。其他宿主不使用这个字段。面板自己起一个关闭轮询的 MCP 子进程，和模型用的 MCP 服务共用数据目录。它在 `deliverWakeups` 里依次调用 `app_claim_inbox_wakeup`、`$.prompt.submit` 和 `app_finish_inbox_wakeup`。

[thread-context.mjs](../src/server/thread-context.mjs) 读取 ChatGPT 每次调用的 `_meta.threadId` 或 Claude Code 启动进程时提供的 `CLAUDE_CODE_SESSION_ID`，按宿主与会话隔离 OAuth，回调使用发起授权时的对话。空参数打开面板和 `app_get_bootstrap` 都优先查找该对话的绑定。没有 thread ID 时沿用原来的手动选择和临时租约。

[生命周期检查](../src/hosts/codex-lifecycle.mjs) 跟踪插件的启用状态。一个对话的 MCP 连接断开时，后台进程继续监听。宿主退出、用户禁用或卸载插件时结束托管轮询。

Antigravity 的 MCP 和 Sidecar 都预加载[原生进程生命周期检查](../src/hosts/antigravity-lifecycle.mjs)。每个进程检查自己的父进程和启动文件，发现安装已被替换时执行自身的正常退出流程。只有持锁的进程会释放监听锁。[升级脚本](../scripts/install-antigravity.mjs) 负责校验安装包并恢复启用状态。

## 三个容易混淆的 ID

| 标识 | 作用 | 保存位置 |
| --- | --- | --- |
| `identityId` | 以哪个 Bot 或真人账号操作 Slack。有对话元数据时使用当前对话的绑定，其他情况下多身份需明确指定 | `config.json` 的 `identities[].id` |
| `paneId` | 当前哪个侧栏实例持有该身份，正在看哪个频道或线程 | SQLite 的 `identity_leases`，活跃期 15 秒 |
| `target.sessionId` | 侧栏离线后把通知交给哪个宿主会话，与 `target.adapter` 搭配使用 | `config.json` 的身份配置 |

`app_bind_pane_identity` 申请临时租约。在支持 thread ID 的宿主中，它还会保存长期投递目标。其他宿主可以通过 `slack_bind_conversation` 登记目标。排查“面板能用，关掉后却没通知”时，需要分别检查这两处。

[paths.mjs](../src/shared/paths.mjs) 通过 `SLACK_SIDEBAR_HOST` 选择当前宿主。默认目录为 `~/.slack-sidebar/hosts/<host>/`。

- `config.json` 保存身份凭证、投递目标和唤醒规则。[config.mjs](../src/shared/config.mjs) 的 `normalizeConfig` 规范化当前版本的身份、绑定、App Factory 与各工作区的管理应用（`appManagers`），`getSafeIdentitySummary` 生成供界面和工具使用的身份摘要。
- `slack-cache.db` 使用 SQLite WAL 模式。MCP Server 和轮询器通过它共享消息、租约和队列。`kv_state` 记录最近视图、同步序号 `last_sync_seq` 和轮询心跳 `sidecar_heartbeat`。
- `run/` 存放进程锁等运行文件。设置 `SLACK_SIDEBAR_DATA_DIR` 后，运行文件也会转到指定目录，除非另设 `SLACK_SIDEBAR_RUNTIME_DIR`。

所有客户端都从自己的数据目录启动。配置格式为 `schemaVersion: 4`。未知版本或损坏的配置会阻止写入，避免把已有配置误当成空白文件。

## 沿功能读代码

### 1. 接入身份并打开频道

1. [IdentityOnboarding.tsx](../src/ui/components/IdentityOnboarding.tsx) 分三步：第 1 步授权配置令牌，第 2 步新建或导入身份，第 3 步选频道。App Factory 创建 Bot 走 `app_create_bot_via_factory`，导入 Bot Token 走 `app_add_bot_token`，真人账号走 `app_start_user_oauth`。面板打开时新绑定的身份先进入第 3 步（React 面板的 `pickingChannel`，原生面板的 `screen: 'channels'`），选定频道后才进入消息页。
2. [oauth.mjs](../src/shared/oauth.mjs) 处理授权和令牌续期。[回调页](./oauth-callback.html) 将浏览器带回本地监听地址。授权完成后，服务端用 `upsertIdentityConfig` 保存身份并同步用户与频道。手动添加 Bot Token 直接验证凭证，[bot-scopes.mjs](../src/shared/bot-scopes.mjs) 从 `auth.test` 的 `x-oauth-scopes` 响应头读出它缺的权限。`app_prepare_bot_scopes` 让[管理应用](../src/shared/app-manager.mjs)接管它的 Slack App、加权限并重新安装，第一次返回管理应用的授权页。带 `byHand` 时只加权限，返回 App 自己的页面。`app_check_bot_scopes` 检查新权限是否生效。
3. `buildUiState` 决定页面阶段。`unbound` 展示身份选择，`wait_channel` 展示[加入频道页](../src/ui/components/WaitChannelView.tsx)，`active` 展示消息。[会话类型规则](../src/shared/conversations.mjs) 限制 Bot 只处理已加入的公开频道和私有频道。真人账号还支持一对一和多人私信。绑定后，`active` 阶段仍可加入公开频道（`app_join_public_channel`）。Bot 可以退出频道（`app_leave_channel`，见 [LeaveChannelBar.tsx](../src/ui/components/LeaveChannelBar.tsx)），真人账号在 Slack 里发送 `/leave` 退出。
4. [App.tsx](../src/ui/App.tsx) 连接宿主后调用 `app_get_bootstrap`，再定期调用 `app_poll_updates` 续租。可见时每轮等待 2 秒。按对话绑定的面板隐藏时暂停续租，恢复可见时重新读取绑定和视图。其他模式隐藏时每轮等待 3 秒。服务端用 `lastSeq` 判断是否返回完整状态，序号没变时仍可带回待投递通知。

### 2. 新消息如何到达 Agent

轮询器访问 Slack，侧栏向 MCP Server 查询本地状态。这两个循环独立运行。排查同步延迟时，先看轮询心跳和频道分组。

Bot 默认监听所有已加入频道（`all_joined`），真人账号默认监听当前频道和星标频道（`active_only`）。同一频道只要有一个未静音的身份满足监听条件，就进入每轮同步的高频组。其余频道进入低频组，轮询器至少间隔 20 秒尝试同步一批，每批最多 5 个。

1. **拉取**　`pollTick` 重新读取配置，按身份检查令牌，按工作区同步用户，按身份更新已加入频道。[slack-api.mjs](../src/shared/slack-api.mjs) 的 `syncIdentityChannels` 为新加入的频道设置初始游标，避免把已有历史当作新通知。
2. **缓存**　按工作区和频道分组后，`syncIdentityChannelHistory` 调用 `conversations.history`，必要时补取线程回复。[db.mjs](../src/shared/db.mjs) 的 `upsertMessages` 按 `(channel_id, ts)` 写入共享缓存。轮询每轮结束后默认等待 3 秒，可配置为 3 到 60 秒。
3. **匹配**　`evaluateAndEnqueueIdentityInbox` 读取各身份在 `identity_channels.cursor_ts` 之后的消息。[evaluateIdentityWakeupMatch](../src/shared/wakeup-matcher.mjs) 先检查开关、静音、发送者和监听范围，再依次匹配提及、私信、关键词和全部消息。连续自动化消息超过阈值时记录 `blocked_hop_limit`。
4. **入队**　`identity_inbox` 以 `(identity_id, channel_id, ts)` 去重。在线和离线两条路径都通过 `tryClaimInboxItem` 认领，投递完成后用 `finishInboxItem` 记录结果。

```mermaid
flowchart TD
    Q["identity_inbox 待投递"] --> B{"已绑定 Codex 对话？"}
    B -->|是| D["dispatchOfflineInboxItems"]
    B -->|否| L{"身份租约有效？"}
    L -->|是| P["侧栏轮询取得 pendingWakeups"]
    P --> C["app_claim_inbox_wakeup"]
    C -->|认领成功| M["app.sendMessage 通知当前 Agent"]
    M --> F["记录 sent 或 failed"]
    L -->|否| D
    D -->|缺少必要会话或 CLI| W["pending_pane 等待后续投递"]
    D -->|可投递且认领成功| H["dispatchToHostTarget 调用宿主 CLI"]
    H --> F
    H -->|绑定的 Codex 对话已有写入进程| A["thread/queue/add 提交给原进程"]
    A --> K["queued 等待原进程开始新回合"]
    K --> R["refreshQueuedReceipts 按消息 ID 核对回合"]
    R -->|完成或失败| F
    R -->|超时或绑定变化| U["unconfirmed 保留记录"]
```

在线路径见 [App.tsx](../src/ui/App.tsx) 的 `dispatchPendingWakeups`。后台路径由 `createDispatchCoordinator` 防止同一身份或同一目标会话并发执行。后台任务定期更新认领时间，超过 45 秒未续期的认领可被回收。

已绑定的 Codex 对话始终走后台路径。只有在新回合启动前明确收到绑定对话的写入冲突时，才会切换到 Codex 队列。队列和回合都使用同一个消息 ID，由对话、身份、频道与 Slack 时间戳生成。后台只查询已排队消息的回执，不会因等待过久而重发。发现对应回合时显示 `started`，确认完成后记为 `sent`。若回合很快结束，记录可直接从 `queued` 变成 `sent`。

**如何确认是否回帖**　`identity_inbox.status = 'sent'` 表示通知已交给宿主。要确认插件是否向 Slack 回帖，检查 `postMessageAsIdentity` 返回的 Slack 消息时间戳 `ts`，以及 `messages` 中对应的频道、`thread_ts` 和 `source`。

### 3. 读线程、搜索和发消息

| 操作 | 调用路径 | 关键行为 |
| --- | --- | --- |
| 打开授权页和消息中的网页链接 | [App.tsx](../src/ui/App.tsx) 的 `openExternalUrl` → `app_open_external_url` → [system-browser.mjs](../src/shared/system-browser.mjs) | 本机 Codex、Claude Code 和 `all` 模式调用系统默认浏览器，仅允许 HTTP 和 HTTPS。调用失败时保留手动复制入口，其他独立宿主沿用原有打开方式 |
| 打开线程 | `openThread` → `app_select_view` → 按需调用 `app_sync_thread` | 先显示缓存。回复缺失、距上次同步超过 10 秒或强制刷新时拉取远端 |
| 搜索 | `app_search_messages` 或 `slack_search_messages` → `searchMessagesAsIdentity` | 按身份已加入的频道过滤。真人账号可选远端搜索，侧栏遇到远端错误会回退到缓存 |
| 向 Slack 发送 | [MessageComposer.tsx](../src/ui/components/MessageComposer.tsx) → `app_send_message`，或模型调用 `slack_send_message` | 都进入 `postMessageAsIdentity`，解析提及，调用 `chat.postMessage`，写入缓存。来源分别为 `ui_sent` 和 `agent_sent`。带附件时，[outgoing-files.mjs](../src/shared/outgoing-files.mjs) 读取并检查文件，`shareFiles` 依次调用 `files.getUploadURLExternal`、上传地址和 `files.completeUploadExternal`，再用 `files.info` 找到发出的消息 |
| 撤回 | `app_delete_message` 或 `slack_delete_message` → `deleteMessageAsIdentity` | 调用 `chat.delete`，删除随消息上传且没有分享到别处的附件，清理本地消息并更新父消息回复数 |

## 开发与排查

在仓库根目录执行。测试会读取构建产物，需要先构建。

```sh
npm run typecheck
npm run build
npm test
```

[tsconfig.json](../tsconfig.json) 只检查 `src/ui`，并通过 `allowJs` 读取面板协议的类型。[构建脚本](../scripts/build-ui.mjs) 将脚本和样式内联到 `dist/app.html`，MCP Server 读取它作为 UI 资源。[smoke.test.mjs](../test/smoke.test.mjs) 覆盖 MCP 协议、SQLite、授权、路由和宿主适配器。执行 `npm run test:plugin` 会额外构建插件并调用本机 Codex，使用临时 HOME、临时插件市场和模拟的 Slack 接口。

| 现象 | 优先检查 |
| --- | --- |
| 侧栏正常，消息不更新 | `node src/cli/index.mjs doctor --host all` 对照宿主、数据目录、锁持有者和 `sidecar_heartbeat`，再看 `messages` 有无新记录 |
| 消息已缓存，Agent 没收到 | 查该身份的 `identity_channels` 游标、静音和星标，再看 `identity_inbox.status`、`detail` 和租约。按身份匹配的入口为 `evaluateAndEnqueueIdentityInbox` |
| 改设置后行为不符 | 从 [SettingsSheet.tsx](../src/ui/components/SettingsSheet.tsx) 跟到 `app_save_identity_settings`、`normalizeIdentity` 及实际使用该选项的函数 |
| 新增宿主 | 参照 [Codex 适配器](../src/hosts/codex.mjs) 写一个档案：`session`、`pollMode`、`panel`、`opensSystemBrowser`、`bindingInstruction`、打包用的 `package`、README 表格用的 `docs`，以及投递相关的 `buildInvocation`、`parseOutput`。构建脚本按 `package` 打包，`npm run gen:docs` 按 `docs` 重写 README 的三端表格。在 [hosts/index.mjs](../src/hosts/index.mjs) 注册后，[宿主一致性测试](../test/hosts.test.mjs) 会自动覆盖它。共享代码不需要改，测试也禁止在共享代码里比较宿主名 |

### 插件回归检查

- [插件集成测试](../test/codex-plugin.test.mjs) 通过真实 Codex app-server 验证插件安装、工具与 UI 资源发现、两个对话分别授权、切回后恢复以及禁用停机。
- [MCP 测试](../test/smoke.test.mjs) 验证并发授权、取消与重试、绑定接管、跨对话误操作保护，以及所有 stdio 客户端退出后的消息同步。
- [桌面插件测试](../test/desktop-plugin.test.mjs) 验证三个分发包的一致性、Claude 双会话隔离和重连、Antigravity 原生入口与外部轮询器，并调用可用的 Claude Code 和 Antigravity CLI 执行隔离安装。
- [原生面板测试](../test/mod/pane.test.tsx) 用 `npm run test:mod` 在 Claude Code 的模组测试器里运行，覆盖绑定、读写、Thread、创建和授权 Bot、设置页、状态栏和布局。
- 上述测试均使用隔离数据目录。[模拟 Slack 服务](../test/fixtures/thread-slack.mjs) 在本机生成授权结果和测试消息，不需要真实令牌。
