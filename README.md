# Slack Sidebar for Google Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Version](https://img.shields.io/badge/version-2.1.0-4A154B)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933)

**Slack Sidebar** 是为 Google Antigravity 打造的右侧边栏（及全屏视图）**Slack 会话面板 + Sidecar 自动唤醒插件**。

从 **v2.0.0** 起全面升级为 **零配置纯用户一键登录（PKCE Public Client）**：装好插件后无需自己创建 Slack App、无需填写任何 Client ID / Client Secret、也无需拉 Bot 进群——点击 **「使用 Slack 一键登录」**，浏览器确认授权即可直接同步全工作区的公共频道、私密群组、1:1 私信（DM）与多人私信（MPIM）。

---

## 核心特性

- **零配置 PKCE 浏览器一键登录**
  - 插件内置已激活 Public Distribution 的公共纯用户 Slack App（`Client ID: 12783570504215.12800166108594`，无 Client Secret），采用标准 RFC-7636 PKCE（`S256`）授权流。
  - 点击登录后，通过零服务端状态的 GitHub Pages 回调页（https://yuec.github.io/slack-sidebar/oauth-callback.html）安全跳转回本机 `127.0.0.1` 回环端口完成换票，Token 全程仅保存在本机。
- **12 小时令牌静默续期 + 纯用户 3 秒同步**
  - 内置跨进程 SQLite 事务锁（`oauth_refresh_lock`），Sidecar 与 MCP Server 并发请求时安全完成单次 Refresh Token 轮换（Access Token 约 12 小时过期前自动静默刷新；Refresh Token 有效期 30 天，到期后侧边栏直接提示一键重新登录）。
  - 纯用户身份轮询同步（默认 **3 秒**），完整覆盖公共频道、私密群组与全部私信，不依赖 Bot 入群。
- **完整侧边栏 Slack 交互体验**
  - **频道与私信列表**：支持关键词筛选、未读数角标与星标置顶（Watched）。
  - **Thread 线程面板**：点击回复计数即可打开 Thread 面板独立加载与回复讨论串。
  - **`@` 智能补全与原生通知**：输入 `@` 弹出工作区成员与 `@here` / `@channel` 候选，发送时自动解析为 Slack 原生 `<@USER_ID>` / `<!here>` / `<!channel>`，同时保护代码块与邮箱地址不被误替换。
  - **消息引用（主消息 & Thread）**：悬停消息点击 **「引用」**，会在输入框上方显示引用预览条，发送时自动格式化为 Slack 引用块（`> *作者*：...`）。
  - **本人消息撤回**：悬停自己发送的消息点击 **「撤回」** -> 内联 **「确认撤回?」**（3.5 秒自动复位），确认后调用 Slack `chat.delete` 删除并同步清理本地缓存。
  - **输入法组合态防误触**：内置 `compositionstart` / `compositionend` 与 `isComposing` / `keyCode === 229` 防护，修复切换中英文或输入法候选上屏时按 `Enter` 误发送的问题。
- **与 Antigravity Agent 深度协同**
  - **一键上下文传递**：工具栏 **「附带」** 与 **「问 Agent」** 可快速将当前频道或 Thread 会话送入左侧对话。
  - **事件驱动自动唤醒（绝不代答）**：支持 `active-pane`（侧边栏联动当前对话，推荐）、`send-message`（唤醒指定 Conversation ID）、`new-conversation`（新建对话）三种模式，支持 **被 `@我` 时**、**收到 1:1 私信（DM）时**、**当前频道所有消息** 与 **额外关键词 + 冷却时间** 规则。插件仅向 Agent 投递精简的 `[Slack]` 事件通知（静态交互指令已沉入插件 `rules/AGENTS.md` 与 MCP `instructions`），是否回复及如何回复完全由模型与用户决定。
- **开箱即用 Demo 模式**
  - 未登录前自动提供本地 Demo 演示数据，支持「模拟来信」与「模拟 `@我` 唤醒」按钮随时验证联动效果。

---

## 架构与 OAuth PKCE 安全流程

### 运行架构

```text
+-----------------------------------+       MCP Tools / UI       +-----------------------------+
|  Antigravity Side Panel / Global  | <------------------------> |   MCP Server (mcp-server)   |
| (React + shadcn/ui AI Elements)   |                            |  12 Model Tools + App Tools |
+-----------------------------------+                            +--------------+--------------+
                                                                                |
                                                                 SQLite WAL + Cross-Process Lock
                                                                       (node:sqlite / syncSeq)
                                                                                |
+-----------------------------------+    Web API (xoxe.xoxp-)    +--------------+--------------+
|      Slack Workspace APIs         | <========================> |  Realtime Sidecar Service   |
|  3s Pure-User Poll + Token Refresh|                            |  Sync + Wakeup Dispatcher   |
+-----------------------------------+                            +-----------------------------+
```

### 一键 PKCE 授权时序

```text
1. 用户点击「使用 Slack 一键登录」
   -> 本机启动临时回环监听 127.0.0.1:<port>/oauth/callback (默认 29481，冲突自动顺延)
   -> 生成随机 code_verifier + S256 code_challenge，打开 Slack 授权页
2. 用户在浏览器确认授权
   -> Slack 重定向到 https://yuec.github.io/slack-sidebar/oauth-callback.html?code=...&state=...
3. 静态回调页从 state 提取端口并立即跳转回 http://127.0.0.1:<port>/oauth/callback
   -> 本机校验 state 与 code_verifier，直接向 Slack oauth.v2.access 换取 xoxe.xoxp- 与 Refresh Token
   -> 令牌以 0600 权限写入本机 ~/.gemini/antigravity/slack-sidebar-data/config.json，立即开始同步
```

---

## 30 秒快速安装与使用

### 1. 环境要求

- **Google Antigravity**
- **Node.js >= 22.5.0**（使用 Node.js 内置的 `node:sqlite` 模块）

### 2. 克隆与构建安装

```bash
git clone https://github.com/yuec/slack-sidebar.git ~/.gemini/config/plugins/slack-sidebar
cd ~/.gemini/config/plugins/slack-sidebar
npm install
npm run build
```

### 3. 一键登录 Slack

1. 在 Antigravity 插件管理中确认启用 **Slack Sidebar**（如先前已安装旧版，刷新 MCP Servers 并关闭重开右侧 `Slack` 标签页即可）。
2. 点击 Antigravity 右侧边栏的 **`+`** 号选择 **Slack**（或让 Agent 调用 `open_slack_sidebar`）。
3. 点击 Demo 横幅中的 **「一键登录 Slack」**（或右上角 **⚙ 设置 -> 「使用 Slack 一键登录」**）。
4. 在打开的浏览器页面选择工作区并点击 **Allow**（如所在企业开启了应用审批，首次需工作区管理员批准一次）。
5. 浏览器跳回提示「Slack 授权成功」后，侧边栏会自动退出 Demo 模式并同步你的频道与私信。

> **关于 Refresh Token 生命周期**：Slack 对开启 PKCE 的公开应用默认启用 Token Rotation（Access Token 约 12 小时自动无感刷新，Refresh Token 最长 30 天有效）。若连续超过 30 天未使用导致凭证失效，侧边栏账号卡片会弹出提示，点击一次 **「切换 / 重新登录」** 即可恢复。

---

## 日常使用指南

- **发送与换行**：按 `Enter` 发送消息，按 `Shift+Enter` 换行；中文输入法拼写及中英文切换过程中按 `Enter` 不会误发送。
- **`@` 成员补全**：在主输入框或 Thread 输入框输入 `@` 即可弹出成员列表与 `@here` / `@channel`，使用上下方向键和 `Enter` / `Tab` 插入。
- **消息搜索（`Cmd/Ctrl+F` 或顶部搜索图标）**：支持在当前频道消息流内即时高亮与 `Enter` / `Shift+Enter`（`↑` / `↓`）上下跳转、切换 **「仅看命中」** 过滤、展开同一频道内 **更早历史缓存与 Thread 回复命中**，以及切换 **「全部频道」** 跨频道检索或开启 **「Slack 远端搜索」** 直接调用工作区搜索 API 并点击跳转到对应频道/线程。
- **消息引用与撤回**：鼠标悬停在消息右上角：
  - 点击 **「引用」**：在对应输入框上方挂载引用预览条（主消息与 Thread 内均支持），可随时点击 `✕` 取消。
  - 点击 **「撤回」**（仅自己发送的消息显示）：按钮切换为 **「确认撤回?」**，再次点击即可删除消息（3.5 秒未二次点击自动复位）。
- **自动唤醒配置建议**：
  - 伴随编码推荐使用 **`active-pane`（当前对话，侧边栏联动）**：仅当右侧面板当前选中的 Slack 频道收到满足规则的消息时，精确唤醒当前对话，自动忽略自己发出的消息。
  - 后台静默值守可使用 **`send-message`** 或 **`new-conversation`** 模式，建议配合 **「仅在已加星标（★）的频道触发」** 使用。

---

## MCP 工具与资源总览

### 对模型暴露的 MCP 工具（12 个）

| 工具名 | 作用 |
| :--- | :--- |
| `open_slack_sidebar` | 打开或聚焦右侧边栏 / 全屏 Slack 面板（可直达指定 `channelId` / `threadTs`） |
| `slack_get_active_context` | 读取用户当前在侧边栏正在浏览的频道或 Thread 最新消息与 Sidecar 状态 |
| `slack_list_channels` | 列出或搜索公共频道、私密群组、1:1 私信 DM 与多人私信（支持 `refresh`） |
| `slack_read_messages` | 按频道 ID 或名称读取消息历史（支持 `refresh` 实时拉取） |
| `slack_read_thread` | 读取指定消息的完整 Thread 讨论串（支持 `refresh` 实时拉取） |
| `slack_search_messages` | 搜索本地 SQLite 实时缓存，或当 `useSlackApi=true` 时调用 Slack `search.messages` API |
| `slack_send_message` | 以本人身份发送频道消息或 Thread 回复（支持 `@` 提及自动解析与可选 `quoteTs` 引用消息） |
| `slack_delete_message` | 撤回或删除本人发送的 Slack 消息或 Thread 回复（调用 `chat.delete` 并同步本地缓存） |
| `slack_sidecar_status` | 查看 Sidecar 运行心跳、轮询同步状态、关注频道与最近唤醒日志 |
| `slack_get_config` | 查看全部非敏感配置项、Schema 说明、环境变量覆盖、掩码 Token 状态与能力清单 |
| `slack_update_config` | 动态修改非敏感运行参数（`demoMode` / `pollIntervalSec`）与自动唤醒规则 |
| `slack_set_watch_channel` | 为指定频道添加或取消星标关注（`watched`） |

### 对模型暴露的 MCP 资源（3 个）

| 资源 URI | MIME 类型 | 说明 |
| :--- | :--- | :--- |
| `slack://active` | `text/plain` | 侧边栏当前激活会话的纯文本记录 |
| `slack://channel/{channelId}` | `text/plain` | 指定频道 ID 的消息纯文本记录 |
| `slack://config` | `application/json` | 非敏感配置值、Schema 说明、关注频道、Sidecar 状态与能力目录 JSON |

---

## 完整配置项与环境变量参考表

配置文件默认位于 `~/.gemini/antigravity/slack-sidebar-data/config.json`（权限 `0600`，可通过环境变量 `SLACK_SIDEBAR_DATA_DIR` 修改数据目录）。同名环境变量优先级高于本地配置文件。

| 配置项 | 类型 / 默认值 | 环境变量覆盖 | 模型可读写 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `demoMode` | `boolean` (`true`) | `SLACK_DEMO_MODE` | 是 | 是否启用本地 Demo 演示模式 |
| `pollIntervalSec` | `integer 3..60` (`3`) | `SLACK_POLL_INTERVAL_SEC` | 是 | 纯用户轮询同步活跃频道与 DM 的间隔（秒） |
| `wakeup.enabled` | `boolean` (`false`) | `SLACK_WAKEUP_ENABLED` | 是 | 是否启用消息事件自动唤醒 |
| `wakeup.mode` | `active-pane \| send-message \| new-conversation` (`active-pane`) | `SLACK_WAKEUP_MODE` | 是 | 唤醒分发方式（侧边栏联动当前对话 / 指定对话 / 新建对话） |
| `wakeup.targetConversationId` | `string` (`""`) | `SLACK_WAKEUP_CONVERSATION_ID` | 是 | `send-message` 模式下的目标 Conversation ID |
| `wakeup.triggerOnSelfMention` | `boolean` (`true`) | `SLACK_WAKEUP_SELF_MENTION` | 是 | 收到 `@我`（匹配真实 Slack User ID 与最新用户名）时触发唤醒 |
| `wakeup.triggerOnDirectMessage` | `boolean` (`true`) | `SLACK_WAKEUP_DM` | 是 | 收到 1:1 私信（DM）时无需 `@我` 直接触发唤醒 |
| `wakeup.triggerOnAllMessages` | `boolean` (`false`) | `SLACK_WAKEUP_ALL_MESSAGES` | 是 | 收到频道内任意他人消息时触发唤醒 |
| `wakeup.triggerKeywords` | `string[]` (`[]`) | `SLACK_WAKEUP_KEYWORDS` | 是 | 额外大小写不敏感触发关键词（环境变量可用逗号或换行分隔） |
| `wakeup.watchedChannelsOnly` | `boolean` (`false`) | `SLACK_WAKEUP_WATCHED_ONLY` | 是 | 是否仅在已加星标（★）频道触发（`active-pane` 模式下忽略此限制） |
| `wakeup.activeChannelOnly` | `boolean` (`true`) | `SLACK_WAKEUP_ACTIVE_ONLY` | 是 | 仅当右侧边栏当前选中该频道时触发唤醒 |
| `wakeup.cooldownSec` | `integer 0..3600` (`0`) | `SLACK_WAKEUP_COOLDOWN_SEC` | 是 | 同频道两次唤醒之间的最小冷却间隔（秒，`0` 表示不冷却） |
| `userToken` | `secret(xoxp-/xoxe.xoxp-)` (`""`) | `SLACK_USER_TOKEN` | 仅掩码只读 | 主 Slack User OAuth Token（一键登录获取并自动续期） |
| `refreshToken` | `secret(xoxe-)` (`""`) | `SLACK_REFRESH_TOKEN` | 仅掩码只读 | 单次轮换 Refresh Token（PKCE 模式最长 30 天有效） |
| `tokenExpiresAt` | `number` (`0`) | `SLACK_TOKEN_EXPIRES_AT` | 仅只读 | 当前 Access Token 过期时间戳（毫秒，`0` 表示非轮换令牌） |

### Fork / 自托管可选环境变量（一般用户无需配置）

如你需要基于自己 Fork 的仓库与自行创建的 Public PKCE Slack App（参考 [slack-app-manifest.yaml](./slack-app-manifest.yaml)）运行，可通过 `mcp_config.json` 或系统环境变量覆盖内置公共客户端配置：

| 环境变量 | 说明 | 默认内置值 |
| :--- | :--- | :--- |
| `SLACK_OAUTH_CLIENT_ID` | 自定义公共 PKCE Slack App 的 Client ID | `12783570504215.12800166108594` |
| `SLACK_OAUTH_REDIRECT_URI` | 自定义静态 HTTPS 回调桥接页地址 | `https://yuec.github.io/slack-sidebar/oauth-callback.html` |

---

## 数据存储与安全说明

- **本机数据隔离**：所有配置（`config.json`）与消息缓存（`slack-cache.db` SQLite WAL 数据库）均存储在 `~/.gemini/antigravity/slack-sidebar-data/`（可通过 `SLACK_SIDEBAR_DATA_DIR` 重定向），目录权限 `0700`，配置文件写入强制设置 `0600`。
- **零 Client Secret 设计**：公开 PKCE App 无 Client Secret；GitHub Pages 静态回调页 `docs/oauth-callback.html` 不接触任何 Token，仅将一次性 `code` 与 `state` 转发回本机 `127.0.0.1`。
- **零明文泄漏给模型**：`userToken` 与 `refreshToken` 永远不会暴露给任何模型工具；`slack_get_config`、`slack_sidecar_status` 与 `slack://config` 仅返回掩码与状态标识。

---

## 本地开发与测试

### 目录结构

```text
slack-sidebar/
├── plugin.json                      # Antigravity 插件元信息
├── mcp_config.json                  # MCP Server 启动定义
├── sidecars/realtime/sidecar.json   # 后台轮询与唤醒 Sidecar 定义
├── components.json                  # shadcn/ui 配置（New York 风格）
├── vite.config.ts                   # Vite + Tailwind CSS v4 IIFE 构建配置
├── tsconfig.json                    # 前端 TypeScript 严格类型检查配置
├── docs/oauth-callback.html         # GitHub Pages 静态 HTTPS OAuth 回调转发页
├── slack-app-manifest.yaml          # 参考 Public PKCE Slack App Manifest 模板
├── assets/logo.svg                  # 插件图标
├── rules/AGENTS.md                  # 常驻唤醒处理规范（避免在聊天中重复灌水提示词）
├── skills/slack-sidebar/SKILL.md    # 供 Agent 参考的插件工作流技能说明
├── scripts/build-ui.mjs             # Vite 构建并内联生成单文件 dist/app.html
├── src/
│   ├── server/mcp-server.mjs        # MCP Server（模型工具 / 资源 / App 内部工具）
│   ├── sidecar/realtime-sidecar.mjs # 后台 Sidecar（Token 自动续期 / 轮询 / 唤醒分发）
│   ├── shared/                      # config / db / oauth / slack-api / wakeup-matcher / demo-seed
│   └── ui/                          # React 19 + TypeScript + shadcn/ui + AI Elements 前端源码（MessageScroller / Message / Bubble / Marker / InputGroup / Attachment / Item / Empty）
└── test/smoke.test.mjs              # 集成与冒烟测试套件
```

### 常用命令

```bash
# 1. 类型检查与构建单文件侧边栏前端（生成 dist/app.html）
npm run typecheck
npm run build

# 2. 运行全套集成与冒烟测试
npm test
```

> **提示**：修改 `src/ui/` 并执行 `npm run build` 后，若右侧边栏当前已打开且缓存了旧页面，请先点击右侧 **Slack** 标签页上的 `×` 关闭，再点击 `+` 重新打开 **Slack** 即可加载最新版本。

---

## License

本项目采用 [MIT License](./LICENSE) 开源许可。
