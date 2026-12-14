# Slack Sidebar for ChatGPT Desktop, Claude Desktop & Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Version](https://img.shields.io/badge/version-4.2.1-4A154B)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933)

**Slack Sidebar** 为 ChatGPT 桌面版、Claude Desktop 和 Antigravity 提供同一套 Slack 工具、React 面板与消息同步逻辑。三个客户端都支持按会话绑定 Bot，关闭面板后仍可同步。普通 Claude 聊天和 Claude Code 使用同一份安装包，各自保存凭证与会话绑定。

Bot 只同步已加入的公开频道、私有频道及其线程。新建 Bot 不申请一对一或多人私信的读取权限。已授权的 Bot 同样按频道范围运行，无需重新授权。真人账号仍可浏览、搜索和接收私信。

## 构建三个插件

在仓库根目录使用 Node.js 22.5 或更高版本运行以下命令。构建产物包含运行依赖，不打包本机配置、令牌或数据库。

```sh
npm ci
npm run build:plugin
```

三个插件从同一个 [skills 目录](./skills/)打包 7 个技能。构建时会启动隔离的 MCP 服务，逐个核对模型可用的工具。参见[三端架构](./docs/plugin-architecture.md)和[代码导读](./docs/code-map.md)。

| 技能 | 适用场景 | 主要工具数 |
| --- | --- | ---: |
| [slack-sidebar](./skills/slack-sidebar/SKILL.md) | 打开面板，恢复当前对话的身份和频道 | 1 |
| [slack-identity](./skills/slack-identity/SKILL.md) | 查看身份、引导创建与授权、绑定会话 | 2 |
| [slack-inbox](./skills/slack-inbox/SKILL.md) | 查看当前上下文、频道、消息和讨论串 | 4 |
| [slack-search](./skills/slack-search/SKILL.md) | 检索本地消息，真人账号可按需搜索工作区 | 1 |
| [slack-reply](./skills/slack-reply/SKILL.md) | 拟稿、发送、引用、线程回复和撤回 | 2 |
| [slack-settings](./skills/slack-settings/SKILL.md) | 设置静音、关注、监听范围和唤醒规则 | 3 |
| [slack-diagnostics](./skills/slack-diagnostics/SKILL.md) | 只读核实配置、监听和投递状态 | 2 |

Claude Desktop 普通聊天通过本机 MCP 连接器接收上述技能中的工具指引。会话在面板内绑定，连接器省略手动绑定工具，实际提供 14 个模型工具。Claude Code、ChatGPT/Codex 和 Antigravity 的插件均提供 15 个。侧栏专用的 `app_*` 操作单独统计。

## 在 ChatGPT 桌面版安装

使用支持本地插件的 ChatGPT 桌面版和配套的 `codex` 命令。

```sh
codex plugin marketplace add "$PWD"
codex plugin add slack-sidebar@slack-sidebar-local
codex plugin list --marketplace slack-sidebar-local
```

在 **插件 → Slack Sidebar · 本机** 中管理 **Slack Sidebar**。如果列表尚未刷新，重启客户端。在对话右侧 **Show Tabs → Slack** 打开面板，或在聊天中请求打开 Slack 侧栏。该插件在本机运行，目录路径指向本仓库。更新代码后重新构建并执行上面的 `codex plugin add` 命令，重开面板即可。

- **首次授权**　选择已有身份，或在侧栏配置 App Factory 后创建 Bot。本人在系统默认浏览器中完成授权。中断后可在原对话用相同名称重试。启动浏览器失败时可手动复制链接。
- **对话绑定**　使用宿主传入的 thread ID 保存身份和投递目标。其他对话可单独创建和授权 Bot。转移已绑定的身份需要确认接管。只有宿主提供 thread ID 时才会自动绑定。
- **切换对话**　桌面服务运行期间，多个面板共享一个后台监听进程。关闭面板仍可同步。禁用本机插件或退出桌面服务会停止托管监听。另行启动的独立守护进程由启动者管理。
- **后台唤醒**　已绑定的 Codex 对话由后台统一投递，关闭侧栏或切走对话也会继续监听。Sidecar 在绑定项目的目录中执行 `codex exec --json resume`，保留 Git 信任检查。设置中指定的工作目录优先，否则通过 `thread/read` 获取。
- **已有对话正在运行**　如果 Codex 在开始新回合前报告该对话已有写入进程，后台会通过本机 Codex 的 `thread/queue/add` 排队。对话空闲时会自动处理，忙碌时会等当前回合结束。无需重复发送。该路径依赖本机 Codex 支持实验性队列接口。
- **投递记录**　`queued` 表示队列已接收，`started` 表示已在绑定对话中找到对应回合，`sent` 表示已确认回合完成。超过等待时间仍未确认会显示 `unconfirmed` 并保留原记录。唤醒不会自动向 Slack 发回执。
- **配置**　插件管理本地 `slack-sidebar` MCP，ChatGPT 独立使用 `~/.slack-sidebar/hosts/codex/`。无需另外添加 MCP 服务。
- **卸载**　使用插件管理或 `codex plugin remove slack-sidebar@slack-sidebar-local`。卸载保留本机配置和 Slack 工作区里的应用。

[插件清单](./plugins/slack-sidebar/plugin.json) · [本机插件市场](./.agents/plugins/marketplace.json)

如果 Show Tabs 提示 `unknown MCP server 'slack-sidebar'`，先在同一项目的新工作对话中打开 Slack。已经运行的旧对话可能仍使用安装前的工具列表。保存工作后完全退出并重新打开 ChatGPT 可让旧对话重新加载配置。无需添加第二份 MCP。

## 在 Claude Desktop 的普通聊天中安装（macOS）

在仓库根目录运行以下命令，再完全退出并重新启动 Claude Desktop。

```sh
npm run install:claude-desktop
```

### 按 Claude 对话独立绑定

已经打开过 Slack 的对话，可直接点击右上角的 Side panel 并选择 Slack 标签，或点击已有卡片里的「在侧栏中打开 Slack」。首次在某个对话建立原生面板时，输入「请调用本机 Slack Sidebar 的 open_slack_sidebar 打开面板」，按提示允许调用。Claude 支持[原生右侧面板](https://claude.com/docs/connectors/building/mcp-apps/display-modes)时将自动打开，具体显示模式由 Claude 决定。

- 在侧栏选择已有 Bot，或配置创建权限并用系统浏览器完成 Slack OAuth。切回同一聊天可恢复绑定和频道。Claude 使用[按对话和连接器隔离的默认沙箱](https://claude.com/docs/connectors/building/mcp-apps/instance-supersession#channel-scope-and-uidomain)。如果客户端没有提供可识别的沙箱，面板会提示从原消息重新打开。
- Claude 在运行且本地服务已连接时，关闭面板或切到其他聊天不会停止监听。离线事件保存在本地，等对应面板重新上线。后台不会启动 Claude Code 代替普通聊天回复。
- [安装脚本](./scripts/claude-desktop.mjs) 将同一套编译产物复制到 `~/.slack-sidebar/clients/claude-desktop/`，只更新 `claude_desktop_config.json` 中的 `mcpServers.slack-sidebar`。独立数据保存在 `~/.slack-sidebar/hosts/claude-desktop/`。重新运行安装命令即可升级。用 `npm run uninstall:claude-desktop` 移除注册，重启 Claude 生效。已有授权和绑定保留。

### 单独检查面板与监听状态

```sh
node src/cli/index.mjs doctor --host claude-desktop
node src/cli/index.mjs doctor --host codex
```

`last panel bootstrap` 记录最近一次面板请求的版本、服务进程、显示模式和会话范围。它不能证明面板仍然可见。`lock` 和 `heartbeat` 用来确认监听进程是否运行。未授权时显示 `idle_no_identity`。

## 在 Claude Code 安装

在同一仓库根目录执行。使用 Claude 桌面版附带的 Claude Code 时，可将命令中的 `claude` 替换为该可执行文件的路径。

```sh
claude plugin marketplace add "$PWD/plugins/claude" --scope user
claude plugin install slack-sidebar@slack-sidebar-local --scope user
claude plugin details slack-sidebar@slack-sidebar-local
claude mcp get plugin:slack-sidebar:slack-sidebar
```

- 输入 `/slack-sidebar`，从菜单中选 `/slack-sidebar:slack-sidebar`，Claude 会调用 `open_slack_sidebar` 打开侧栏。该技能预先允许这个工具，不需要确认权限。也可以让 Claude 检查当前 Slack 身份。支持 MCP Apps 的视图可以渲染面板。纯文本终端可调用工具或技能。本步骤安装 Claude Code 的 7 个技能和 MCP。普通聊天按上节单独注册。
- Claude Code 启动 MCP 时提供的 `CLAUDE_CODE_SESSION_ID` 用于绑定和恢复会话。若 `/clear` 后出现会话变更提示，重新连接该 MCP。缺少会话标识时请手动选择身份。
- 至少一个该插件的 MCP 服务在运行时，内嵌轮询器持续同步。最后一个服务退出后同步停止。此客户端单独使用 `~/.slack-sidebar/hosts/claude-code/`，无需复制其他客户端的授权。

[Claude 插件清单](./plugins/claude/slack-sidebar/.claude-plugin/plugin.json) · [Claude 本地插件市场](./plugins/claude/.claude-plugin/marketplace.json)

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
  - **消息通知**　按身份配置提及、关键词或全部消息规则。真人账号还可以开启私信提醒。面板在线时使用 `app.sendMessage`，离线时由 Sidecar 调用 `agentapi send-message` 通知绑定的对话。收到通知后是否向 Slack 发消息由用户决定。

---

## 架构与 OAuth PKCE 安全流程

### 运行架构

```text
ChatGPT thread / global ─┐
Claude Code MCP Apps ────┼── React UI + Skills ── MCP Server ── Slack API
Antigravity aux_pane ────┘                            │
                                             每个宿主独立的 SQLite
                                                      │
                     managed / embedded / Sidecar ── 同步与唤醒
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
   -> 令牌以 0600 权限写入当前宿主独立目录 ~/.slack-sidebar/hosts/<host>/config.json，立即开始同步
```

---

## 在 Antigravity 安装和使用

### 1. 环境要求

- **Google Antigravity**
- **Node.js >= 22.5.0**（使用 Node.js 内置的 `node:sqlite` 模块）

### 2. 安装原生插件

在仓库根目录执行以下命令，首次安装和后续升级使用相同入口。若 `agy` 未加入 PATH，安装脚本会查找 `~/.gemini/bin/agy`。

```sh
npm run install:antigravity
node src/cli/index.mjs doctor --host antigravity
```

升级会先严格校验安装包，再用 Antigravity 的插件命令重新加载 Slack Sidebar 并保留原有启用状态。覆盖相同版本时也会重新建立 MCP 连接。宿主退出或安装目录被替换时，旧 MCP、监听进程和等待锁的进程会自行退出。关闭单个面板不影响监听。

原生 Sidecar 负责轮询，MCP 使用 `external` 模式。授权、会话绑定和消息存放在 `~/.slack-sidebar/hosts/antigravity/`，独立于安装目录。项目源码应放在插件安装目录之外。

### 3. 一键登录 Slack

1. 在 Antigravity 插件管理中确认启用 **Slack Sidebar**。
2. 点击 Antigravity 右侧边栏的 **`+`** 号选择 **Slack**（或让 Agent 调用 `open_slack_sidebar`）。
3. 在引导页按 **1 一次性授权 -> 2 填英文名创建 -> 3 选群加入** 新建专用 Bot，或展开「已有 Bot 或其他接入方式」粘贴 `xoxb-` / 使用真人账号一键登录。
4. 在打开的浏览器页面选择工作区并点击 **Allow**（如所在企业开启了应用审批，首次需工作区管理员批准一次）。
5. 授权成功后，侧栏自动绑定身份并同步已加入的频道。Bot 还没有加入频道时，按面板提示选择公开频道或从 Slack 中邀请它加入私有频道。

> **关于 Refresh Token 生命周期**：Slack 对开启 PKCE 的公开应用默认启用 Token Rotation（Access Token 约 12 小时自动无感刷新，Refresh Token 最长 30 天有效）。若连续超过 30 天未使用导致凭证失效，侧边栏账号卡片会弹出提示，点击一次 **「切换 / 重新登录」** 即可恢复。

---

## 日常使用指南

- **发送与换行**：按 `Enter` 发送消息，按 `Shift+Enter` 换行；中文输入法拼写及中英文切换过程中按 `Enter` 不会误发送。
- **`@` 成员补全**：在主输入框或 Thread 输入框输入 `@` 即可弹出成员列表与 `@here` / `@channel`，使用上下方向键和 `Enter` / `Tab` 插入。
- **消息搜索（`Cmd/Ctrl+F` 或顶部搜索图标）**：支持在当前频道消息流内即时高亮与 `Enter` / `Shift+Enter`（`↑` / `↓`）上下跳转、切换 **「仅看命中」** 过滤、展开同一频道内 **更早历史缓存与 Thread 回复命中**，以及切换 **「全部频道」** 跨频道检索或开启 **「Slack 远端搜索」** 直接调用工作区搜索 API 并点击跳转到对应频道/线程。
- **消息引用与撤回**：鼠标悬停在消息右上角：
  - 点击 **「引用」**：在对应输入框上方挂载引用预览条（主消息与 Thread 内均支持），可随时点击 `✕` 取消。
  - 点击 **「撤回」**（仅自己发送的消息显示）：按钮切换为 **「确认撤回?」**，再次点击即可删除消息（3.5 秒未二次点击自动复位）。
- **自动唤醒**　Bot 默认监听已加入的所有未静音频道，真人账号默认监听当前频道与星标频道。调整身份设置中的监听范围与唤醒规则即可限制通知。可用 `slack-diagnostics` 检查监听状态。

---

## MCP 工具与资源总览

### 对模型暴露的 MCP 工具（15 个）

| 工具名 | 作用 |
| :--- | :--- |
| `open_slack_sidebar` | 打开或聚焦右侧边栏 / 全屏 Slack 面板（可直达指定 `channelId` / `threadTs`） |
| `slack_list_identities` | 列出身份及绑定、当前面板租约和待处理事件数 |
| `slack_bind_conversation` | 将指定身份绑定至已确认的宿主会话 |
| `slack_set_channel_mute` | 为指定身份静音或恢复频道 |
| `slack_get_active_context` | 读取用户当前在侧边栏正在浏览的频道或 Thread 最新消息与 Sidecar 状态 |
| `slack_list_channels` | 列出或搜索公开和私有频道，真人账号还可查看一对一和多人私信（支持 `refresh`） |
| `slack_read_messages` | 按频道 ID 或名称读取消息历史（支持 `refresh` 实时拉取） |
| `slack_read_thread` | 读取指定消息的完整 Thread 讨论串（支持 `refresh` 实时拉取） |
| `slack_search_messages` | 搜索本地 SQLite 实时缓存，或当 `useSlackApi=true` 时调用 Slack `search.messages` API |
| `slack_send_message` | 以本人身份发送频道消息或 Thread 回复（支持 `@` 提及自动解析与可选 `quoteTs` 引用消息） |
| `slack_delete_message` | 撤回或删除本人发送的 Slack 消息或 Thread 回复（调用 `chat.delete` 并同步本地缓存） |
| `slack_sidecar_status` | 查看 Sidecar 运行心跳、轮询同步状态、关注频道与最近唤醒日志 |
| `slack_get_config` | 查看全部非敏感配置项、Schema 说明、环境变量覆盖、掩码 Token 状态与能力清单 |
| `slack_update_config` | 动态修改非敏感运行参数（`pollIntervalSec`、`listenScope`）与自动唤醒规则 |
| `slack_set_watch_channel` | 为指定频道添加或取消星标关注（`watched`） |

### MCP 文本资源与模板

| 资源 URI | MIME 类型 | 说明 |
| :--- | :--- | :--- |
| `slack://active` | `text/plain` | 侧边栏当前激活会话的纯文本记录 |
| `slack://identity/{identityId}/active` | `text/plain` | 指定身份当前查看的频道或讨论串 |
| `slack://channel/{channelId}` | `text/plain` | 指定频道 ID 的消息纯文本记录 |
| `slack://config` | `application/json` | 非敏感配置值、Schema 说明、关注频道、Sidecar 状态与能力目录 JSON |

---

## 本机配置

4.0 采用全新配置格式。首次打开面板，在对应客户端内配置 App Factory、添加已有 Bot 或登录真人账号。系统不会扫描其他目录来导入身份。不要在聊天里粘贴凭证。

| 位置 | 内容 |
| --- | --- |
| `~/.slack-sidebar/hosts/<host>/config.json` | `schemaVersion: 4`、`pollIntervalSec`、`appFactory` 与 `identities[]`。文件权限为 `0600` |
| `identities[].target` | 宿主 `adapter`、会话 `sessionId` 和后台投递设置 |
| `identities[].listenScope` | `all_joined` 或 `active_only` |
| `identities[].wakeup` | 规则开关、触发条件、关键词、冷却时间及连续自动化消息上限 |
| `slack-cache.db` | 消息、频道成员关系、面板租约、待处理通知和同步心跳 |
| `run/sidecar.lock` | 当前宿主轮询器的进程信息 |

`SLACK_POLL_INTERVAL_SEC` 可以覆盖 3 到 60 秒的同步间隔。宿主清单设置 `SLACK_SIDEBAR_HOST` 和 `SLACK_SIDEBAR_POLL_MODE`。本地测试可使用 `SLACK_SIDEBAR_DATA_DIR` 和 `SLACK_SIDEBAR_RUNTIME_DIR` 指定独立目录。

### Fork / 自托管可选环境变量（一般用户无需配置）

如你需要基于自己 Fork 的仓库与自行创建的 Public PKCE Slack App（参考 [slack-app-manifest.yaml](./slack-app-manifest.yaml)）运行，可通过 `mcp_config.json` 或系统环境变量覆盖内置公共客户端配置：

| 环境变量 | 说明 | 默认内置值 |
| :--- | :--- | :--- |
| `SLACK_OAUTH_CLIENT_ID` | 自定义公共 PKCE Slack App 的 Client ID | `12783570504215.12800166108594` |
| `SLACK_OAUTH_REDIRECT_URI` | 自定义静态 HTTPS 回调桥接页地址 | `https://yuec.github.io/slack-sidebar/oauth-callback.html` |

---

## 数据存储与安全说明

- **客户端独立隔离**　每个宿主使用独立数据目录 `~/.slack-sidebar/hosts/<host>/` 和运行锁。Claude 默认内嵌轮询，ChatGPT 使用托管进程，Antigravity 由宿主启动 Sidecar。可通过 `SLACK_SIDEBAR_DATA_DIR` 和 `SLACK_SIDEBAR_RUNTIME_DIR` 自定义目录。目录权限为 `0700`，凭证文件权限为 `0600`。
- **零 Client Secret 设计**：公开 PKCE App 无 Client Secret；GitHub Pages 静态回调页 `docs/oauth-callback.html` 不接触任何 Token，仅将一次性 `code` 与 `state` 转发回本机 `127.0.0.1`。
- **零明文泄漏给模型**：`accessToken` 与 `refreshToken` 永远不会暴露给任何模型工具；`slack_get_config`、`slack_sidecar_status` 与 `slack://config` 仅返回掩码与状态标识。

---

## 本地开发与测试

### 目录结构

```text
slack-sidebar/
├── .agents/plugins/marketplace.json # ChatGPT 本地插件市场
├── plugins/slack-sidebar/           # ChatGPT 插件清单、MCP 启动定义和技能
├── plugins/claude/                  # Claude 本地插件市场和插件
├── plugins/antigravity/             # 构建生成的原生插件
├── skills/                          # 三端共用的 7 个技能及展示信息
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
├── scripts/build-ui.mjs             # Vite 构建并内联生成单文件 dist/app.html
├── scripts/build-plugin.mjs         # 打包两个 Node 入口、侧栏、图标和许可文件
├── src/
│   ├── hosts/                       # 宿主适配器和插件启停检查
│   ├── server/thread-context.mjs    # 对话身份和 OAuth 会话
│   ├── server/mcp-server.mjs        # MCP Server（模型工具 / 资源 / App 内部工具）
│   ├── sidecar/realtime-sidecar.mjs # 后台 Sidecar（Token 自动续期 / 轮询 / 唤醒分发）
│   ├── shared/                      # config / db / oauth / slack-api / wakeup-matcher
│   └── ui/                          # React 19 + TypeScript + shadcn/ui + AI Elements 前端源码（MessageScroller / Message / Bubble / Marker / InputGroup / Attachment / Item / Empty）
├── test/smoke.test.mjs              # 核心功能与多宿主回归测试
├── test/codex-plugin.test.mjs       # ChatGPT 插件隔离安装与对话切换
└── test/desktop-plugin.test.mjs     # Claude Desktop、Claude Code、Antigravity 及三端一致性检查
```

### 常用命令

```bash
# 1. 类型检查与构建单文件侧边栏前端（生成 dist/app.html）
npm run typecheck
npm run build

# 2. 运行核心功能与多宿主回归测试
npm run check:skills  # 单独核对源码中的技能与四种 MCP 运行模式
npm test

# 3. 重新打包并在临时目录中验证插件。需有 codex，未安装的 claude 和 agy 会跳过相应 CLI 测试
npm run test:plugin
```

更新已安装版本时运行 `npm run build:plugin`，通过对应客户端更新插件，并重开面板。若旧 MCP 进程仍在运行，刷新 MCP 或重启客户端以加载新版服务。

---

## License

本项目采用 [MIT License](./LICENSE) 开源许可。
