# Slack Sidebar for Google Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Version](https://img.shields.io/badge/version-1.10.0-4A154B)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933)

**Slack Sidebar** 是为 Google Antigravity 打造的右侧边栏（及全屏视图）**Slack 实时会话面板 + Sidecar 自动唤醒插件**。

它采用 **纯用户身份（User Identity）架构**：只需通过本地浏览器 OAuth 2.0 一键登录获取 `xoxp-`，再按需搭配 App-Level Token（`xapp-`）即可通过 `user_events` Socket Mode 接收毫秒级实时消息推送——**无需将 Bot 拉进任何群聊，也能完整覆盖公共频道、私密群组、1:1 私信（DM）与多人私信（MPIM）**。

---

## 核心特性

- **纯用户身份实时推送（无需 Bot 进群）**
  - 支持侧边栏内引导式 **Slack 浏览器 OAuth 2.0 登录**，自动完成本地回环回调（默认 `http://localhost:29481/oauth/callback`）并保存 `xoxp-` Token。
  - 配置 `xapp-` 后自动开启基于 `user_events` 的 Socket Mode WebSocket 实时推送，断线时自动回退到低频兜底轮询，无需额外配置 `xoxb-`。
- **完整侧边栏 Slack 交互体验**
  - **频道与私信列表**：支持搜索筛选、未读数角标、星标关注置顶。
  - **Thread 线程面板**：点击消息回复条即可在独立面板同步并回复整串 Thread。
  - **`@` 智能补全与原生通知**：输入 `@` 触发成员候选（及 `@here` / `@channel`），发送时自动将 `@显示名`、`@用户名`、`@here`、`@channel` 解析为 Slack 原生 `<@USER_ID>` / `<!here>` / `<!channel>`（保留代码片段与邮箱地址不被误解析）。
  - **消息引用（主消息 & Thread）**：悬停任意消息点击 **「引用」**，会在输入框上方显示引用预览条，发送时自动格式化为 Slack 引用块（`> *作者*：...`）。
  - **本人消息撤回与实时同步**：本人发送的消息支持悬停 **「撤回」** -> 内联 **「确认撤回?」**（3.5 秒超时自动复位）-> 调用 Slack `chat.delete` 删除；同时监听远端 `message_deleted` 事件实时清理本地缓存。
  - **输入法组合态防误触**：内置 `compositionstart` / `compositionend` 与 `isComposing` / `keyCode === 229` 防护，修复 macOS 等平台切换中英文或输入法候选确认时按 `Enter` 误发送的问题。
- **与 Antigravity Agent 深度协同**
  - **一键上下文传递**：工具栏 **「附带」** 与 **「问 Agent」** 可快速将当前频道或 Thread 会话送入左侧对话。
  - **事件驱动自动唤醒（绝不代答）**：支持 `active-pane`（侧边栏联动当前对话，推荐）、`send-message`（唤醒指定 Conversation ID）、`new-conversation`（唤醒并新建对话）三种模式，支持 **被 `@我` 时**、**收到 1:1 私信（DM）时**、**当前频道所有消息** 及 **额外关键词 + 冷却时间** 规则。插件仅向 Agent 投递中立的 `[Slack Event: ...]` 通知，是否以及如何回复完全由模型与用户决定。
- **开箱即用 Demo 模式**
  - 未配置真实 Slack 凭证时默认进入本地 Demo 演示模式，内置模拟频道、私信与「模拟来信 / 模拟 `@我` 唤醒」按钮，方便即装即试。

---

## 架构概览

```text
+-----------------------------------+       MCP Tools / UI       +-----------------------------+
|  Antigravity Side Panel / Global  | <------------------------> |   MCP Server (mcp-server)   |
|  (HTML/JS/CSS Single Bundle UI)   |                            |  12 Model Tools + App Tools |
+-----------------------------------+                            +--------------+--------------+
                                                                                |
                                                                      SQLite WAL Shared Cache
                                                                       (node:sqlite / syncSeq)
                                                                                |
+-----------------------------------+      Socket Mode (xapp-)   +--------------+--------------+
|      Slack Workspace APIs         | <========================> |  Realtime Sidecar Service   |
|  Web API (xoxp-) & user_events    |    + Fallback Poll (xoxp-) |  Sync + Wakeup Dispatcher   |
+-----------------------------------+                            +-----------------------------+
```

---

## 环境要求与快速安装

### 1. 环境要求

- **Google Antigravity**
- **Node.js >= 22.5.0**（插件使用 Node.js 内置的 `node:sqlite` 模块）

### 2. 克隆与构建安装

将仓库克隆到 Antigravity 的全局插件目录 `~/.gemini/config/plugins/slack-sidebar`，安装依赖并构建侧边栏单文件 UI（`dist/app.html`）：

```bash
git clone https://github.com/yuec/slack-sidebar.git ~/.gemini/config/plugins/slack-sidebar
cd ~/.gemini/config/plugins/slack-sidebar
npm install
npm run build
```

### 3. 启用并打开插件

1. 在 Antigravity 插件管理中启用 **Slack Sidebar**（如先前已存在，刷新或重启 MCP Server 即可）。
2. 打开方式：
   - 点击 Antigravity 右侧边栏的 **`+`** 号，选择 **Slack**；
   - 或在对话中直接向 Agent 发送指令，例如：`打开 Slack 侧边栏`（会触发 `open_slack_sidebar`）。
3. 首次打开默认处于 **Demo 演示模式**，可直接浏览模拟消息或通过顶部操作条体验流程。

---

## 接入真实 Slack 工作区（纯用户身份模式）

### 步骤 1：创建纯用户 Slack App

仓库根目录已提供开箱即用的 Manifest 模板 [slack-app-manifest.yaml](./slack-app-manifest.yaml)，已预配 11 项 User Scopes（`channels:history`、`channels:read`、`chat:write`、`groups:history`、`groups:read`、`im:history`、`im:read`、`mpim:history`、`mpim:read`、`search:read`、`users:read`）、5 项 `user_events`（`message.channels`、`message.groups`、`message.im`、`message.mpim`、`user_change`）、Socket Mode 以及默认 OAuth 回调地址 `http://localhost:29481/oauth/callback`。

- **方式一（界面一键创建，推荐）**：打开 Slack 侧边栏右上角 **⚙ 设置**，在「Slack 账号」卡片中点击 **「一键创建 App」**（也可点击 **「复制 Manifest」** 手动粘贴），跳转到 Slack 页面后点击 **Create** 即可完成创建。
- **方式二（手动导入）**：前往 [Slack API Apps](https://api.slack.com/apps) -> **Create New App** -> **From a manifest** -> 选择工作区并粘贴 [slack-app-manifest.yaml](./slack-app-manifest.yaml) 的内容。

### 步骤 2：授权登录获取 User Token（二选一）

- **方式 A：浏览器一键 OAuth 登录（推荐）**
  1. 在刚才创建的 Slack App 后台进入 **Basic Information -> App Credentials**，复制 `Client ID` 和 `Client Secret`。
  2. 回到 Antigravity 右侧 **Slack** 面板的 **⚙ 设置 -> Slack 账号**，填入 `Client ID` 与 `Client Secret`。
  3. 点击 **「使用 Slack 浏览器登录」**，在弹出的浏览器页面确认授权后，插件会自动换取 `xoxp-`、关闭 Demo 模式并开始同步频道与私信。
- **方式 B：手动填写 `xoxp-` Token**
  1. 在 Slack App 后台进入 **OAuth & Permissions -> Install to Workspace** 安装应用，复制 **User OAuth Token**（`xoxp-` 开头）。
  2. 展开侧边栏设置页底部的 **「连接与高级凭证」**，填入 `xoxp-`、取消勾选 **「启用 Demo 演示模式」**，然后点击 **「保存设置并同步」**。

### 步骤 3：开启 Socket Mode 毫秒级实时推送（推荐）

仅使用步骤 2 获取的 `xoxp-` 即可通过低频轮询正常收发消息；若希望获得毫秒级实时推送与实时删除同步：

1. 在 Slack App 后台进入 **Basic Information -> App-Level Tokens -> Generate Token and Scopes**。
2. 添加 **`connections:write`** 权限并生成 Token（`xapp-` 开头）。
3. 展开侧边栏 **⚙ 设置 -> 连接与高级凭证**，将 Token 填入 **「App-Level Token (`xapp-`)」** 并点击 **「保存设置并同步」**。Sidecar 会在数秒内热加载并切换为纯用户身份 Socket Mode。

> **说明**：`xoxb-`（Bot Token）仅保留在 **「高级兼容选项」** 中，纯用户身份实时推送模式下无需创建或配置 Bot Token。

---

## 日常使用指南

- **发送与换行**：按 `Enter` 发送消息，按 `Shift+Enter` 换行；中文输入法拼写确认及中英文切换过程中按 `Enter` 不会误发送。
- **`@` 成员补全**：在主输入框或 Thread 输入框键入 `@` 即可弹出工作区成员列表（以及 `@here`、`@channel`），通过上下方向键与 `Enter` / `Tab` 插入。
- **消息引用与撤回**：鼠标悬停在消息卡片右上角：
  - 点击 **「引用」**：在对应输入框上方挂载引用预览条（主消息与 Thread 内均支持），可随时点击 `✕` 取消。
  - 点击 **「撤回」**（仅自己发送的消息显示）：按钮变为 **「确认撤回?」**，再次点击即可调用 `chat.delete` 删除消息（3.5 秒内未二次点击会自动恢复）。
- **自动唤醒配置建议**：
  - 日常伴随编码推荐使用 **`active-pane`（当前对话，侧边栏联动）**：仅当右侧面板当前选中的 Slack 频道收到满足条件的消息时，精确唤醒当前 Antigravity 对话，且自动忽略自己发出的消息。
  - 后台静默值守可使用 **`send-message`** 或 **`new-conversation`** 模式，并建议开启 **「仅在已加星标（★）的频道触发」** 避免无关群聊打扰。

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
| `slack_search_messages` | 搜索本地 SQLite 实时缓存，或当 `useSlackApi=true` 时通过 `xoxp-` 调用 Slack `search.messages` |
| `slack_send_message` | 发送频道消息或 Thread 回复（支持 `@` 提及自动解析、可选 `quoteTs` 引用消息及 `sendAs`） |
| `slack_delete_message` | 撤回或删除本人发送的 Slack 消息或 Thread 回复（调用 `chat.delete` 并同步本地缓存） |
| `slack_sidecar_status` | 查看 Sidecar 运行心跳、Socket Mode / 轮询状态、关注频道与最近唤醒日志 |
| `slack_get_config` | 查看全部非敏感配置项、Schema 说明、环境变量覆盖、掩码 Token 状态与能力清单 |
| `slack_update_config` | 动态修改非敏感运行参数与自动唤醒规则（即时保存并同步给 Sidecar 与侧边栏） |
| `slack_set_watch_channel` | 为指定频道添加或取消星标关注（`watched`） |

### 对模型暴露的 MCP 资源（3 个）

| 资源 URI | MIME 类型 | 说明 |
| :--- | :--- | :--- |
| `slack://active` | `text/plain` | 侧边栏当前激活会话的纯文本记录 |
| `slack://channel/{channelId}` | `text/plain` | 指定频道 ID 的消息纯文本记录 |
| `slack://config` | `application/json` | 非敏感配置值、Schema 说明、关注频道、Sidecar 状态与能力目录 JSON |

---

## 完整配置项与环境变量参考表

配置文件默认保存于 `~/.gemini/antigravity/slack-sidebar-data/config.json`（权限 `0600`，可通过环境变量 `SLACK_SIDEBAR_DATA_DIR` 重定向数据目录）。同名环境变量优先级高于本地配置文件。

| 配置项 | 类型 / 默认值 | 环境变量覆盖 | 模型可读写 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `demoMode` | `boolean` (`true`) | `SLACK_DEMO_MODE` | 是 | 是否启用本地 Demo 演示模式 |
| `sendAs` | `auto \| user \| bot` (`auto`) | `SLACK_SEND_AS` | 是 | 发消息默认身份（`auto` 优先使用 `xoxp-`） |
| `pollIntervalSec` | `integer 3..60` (`5`) | `SLACK_POLL_INTERVAL_SEC` | 是 | User Token 兜底轮询间隔（秒；Socket Mode 正常时自动降频至 `>=15s`） |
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
| `userToken` | `secret(xoxp-)` (`""`) | `SLACK_USER_TOKEN` | 仅掩码只读 | 主 Slack User OAuth Token（读取私信、频道及接收 `user_events`） |
| `botToken` | `secret(xoxb-)` (`""`) | `SLACK_BOT_TOKEN` | 仅掩码只读 | 可选 Bot User OAuth Token（纯用户身份实时推送模式下无需填写） |
| `appToken` | `secret(xapp-)` (`""`) | `SLACK_APP_TOKEN` | 仅掩码只读 | App-Level Token（含 `connections:write`，用于 Socket Mode 实时推送） |
| `oauthClientId` | `string` (`""`) | `SLACK_OAUTH_CLIENT_ID` | 仅状态只读 | 用于浏览器 OAuth 2.0 登录的 Slack App Client ID |
| `oauthClientSecret` | `secret` (`""`) | `SLACK_OAUTH_CLIENT_SECRET` | 仅掩码只读 | 用于本地回环 OAuth Code 换取 Token 的 Slack App Client Secret |
| `oauthPort` | `integer 1024..65535` (`29481`) | `SLACK_OAUTH_PORT` | 仅状态只读 | 本地 OAuth 2.0 回调监听端口（对应 `http://localhost:<port>/oauth/callback`） |

---

## 数据存储与安全说明

- **本地数据目录**：所有运行期数据（`config.json` 与 `slack-cache.db` SQLite WAL 数据库）均存储在 `~/.gemini/antigravity/slack-sidebar-data/`（可通过 `SLACK_SIDEBAR_DATA_DIR` 环境变量自定义），与插件代码仓库完全隔离。
- **最小权限控制**：写入 `config.json` 时通过原子重命名强制设置文件权限为 `0600`（数据目录为 `0700`）。
- **零明文泄漏给模型**：所有敏感字段（`userToken`、`botToken`、`appToken`、`oauthClientSecret`）只能由用户在侧边栏 **⚙ 设置**、环境变量或本地 `0600` 配置文件中写入；`slack_get_config`、`slack_sidecar_status` 与 `slack://config` 仅返回布尔状态与前 6 后 4 位掩码，模型工具无权读取或修改任何明文凭证。

---

## 本地开发与测试

### 目录结构

```text
slack-sidebar/
├── plugin.json                      # Antigravity 插件元信息
├── mcp_config.json                  # MCP Server 启动定义
├── sidecars/realtime/sidecar.json   # 后台实时同步 Sidecar 定义
├── slack-app-manifest.yaml          # 一键创建纯用户 Slack App 的 Manifest 模板
├── assets/logo.svg                  # 插件图标
├── skills/slack-sidebar/SKILL.md    # 供 Agent 参考的插件工作流技能说明
├── scripts/build-ui.mjs             # esbuild 单文件 UI 构建脚本（输出 dist/app.html）
├── src/
│   ├── server/mcp-server.mjs        # MCP Server（模型工具 / 资源 / App 内部工具）
│   ├── sidecar/realtime-sidecar.mjs # 后台 Sidecar（Socket Mode / 轮询 / 唤醒分发）
│   ├── shared/                      # config / db / slack-api / oauth / wakeup-matcher / demo-seed
│   └── ui/                          # 侧边栏前端源码（index.html / styles.css / app.mjs）
└── test/smoke.test.mjs              # 集成与冒烟测试套件
```

### 常用命令

```bash
# 1. 构建单文件侧边栏前端（生成 dist/app.html）
npm run build

# 2. 运行全套集成与冒烟测试
npm test
```

> **提示**：在本地修改 `src/ui/` 并执行 `npm run build` 后，若右侧边栏当前已打开且缓存了旧页面，请先关闭右侧的 **Slack** 标签页（点击标签上的 `×`），再点击 `+` 重新打开 **Slack** 即可加载最新版本。

---

## License

本项目采用 [MIT License](./LICENSE) 开源许可。
