# Slack Sidebar for ChatGPT, Claude Code & Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Version](https://img.shields.io/badge/version-4.2.1-4A154B)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933)

**Slack Sidebar** 把 Slack 放进 AI 客户端的侧栏。它支持三个客户端：ChatGPT 桌面版（Codex）、Claude Code（终端和 Claude 桌面版的 Code 标签页）、Antigravity。三端用同一套 Slack 工具、技能和同步程序。每个对话可以绑定自己的 Bot 或真人账号。关闭面板后，后台继续同步，有人 @ 这个身份时会通知绑定的对话。

三端的插件列表和面板标题都显示为 **Slack Sidebar App**。插件 ID 都是 `slack-sidebar`，MCP 服务名也都是 `slack-sidebar`。

各客户端分别保存自己的凭证和绑定。不再支持 Claude 桌面版的普通聊天，在 Claude 里请使用 Code 标签页。

Bot 只同步已加入的公开频道、私有频道及其线程。新建 Bot 不申请一对一或多人私信的读取权限。已授权的 Bot 同样按频道范围运行，无需重新授权。真人账号仍可浏览、搜索和接收私信。

## 三端介绍

三端共用同一份 MCP 服务、16 个模型工具、7 个技能和同一套 Slack 授权流程。各端的差别有四点：面板怎么画，怎么认出当前对话，后台轮询器由谁启动，面板关闭后怎么把通知送进对话。这些差别都写在各自的宿主档案里（[`src/hosts/`](./src/hosts/)），共用代码不判断宿主名。

### ChatGPT 桌面版 / Codex

面板是 React 写的 MCP App，在对话右侧的 **Show Tabs** 里打开。每次工具调用都带 `_meta.threadId`，所以插件知道当前是哪个对话，打开面板就自动绑定。桌面服务托管一个后台轮询进程，所有对话共用它。有人 @ 绑定的身份时，后台用 `codex exec --json resume` 把通知送进那个对话。如果对话正忙，通知进 Codex 的队列，等当前回合结束再处理。

### Claude Code

适用于终端里的 Claude Code，也适用于 Claude 桌面版的 Code 标签页。Code 标签页里的 MCP App 小组件不能调用插件工具，所以这一端用 Claude Code mod 画的原生面板代替 React 面板。输入框上方有一行 Slack 状态栏，点右侧图标打开面板。插件从启动 MCP 时的 `CLAUDE_CODE_SESSION_ID` 认出当前会话，轮询器内嵌在 MCP 进程里。会话开着时，通知直接作为一轮新对话送入。会话关闭后，改用 `claude -p --resume` 送入。原生面板需要 Claude Code 2.1.345 或更高版本。

### Antigravity

面板和 ChatGPT 一样是 React MCP App，从右侧边栏的 **`+` → Slack Sidebar App** 打开（`aux_pane` 入口）。Antigravity 的工具调用不带对话 ID，所以面板用租约选身份，模型再调用一次 `slack_bind_conversation` 登记对话。后台轮询器是宿主按 [`sidecar.json`](./sidecars/realtime/sidecar.json) 启动的原生 Sidecar。面板在线时，通知由面板送进对话。面板关闭后，改用 `agentapi send-message` 送入。

### 面板功能对比

| 功能 | React 面板（ChatGPT、Antigravity） | 原生面板（Claude Code） |
| --- | --- | --- |
| 频道、私信和 Thread | 有 | 有 |
| 发消息、在 Thread 里回复 | 有 | 有 |
| 发附件 | 点回形针选择文件，或者粘贴图片，合计不超过 10 MB | 没有。可以让 Claude 调用 `slack_send_message`，给出文件路径 |
| 星标、静音、唤醒规则、解除绑定 | 有 | 有 |
| 消息搜索 | 有 | 没有。可以让 Claude 调用 `slack_search_messages` |
| 引用和撤回 | 有 | 没有。撤回可以让 Claude 调用 `slack_delete_message` |
| `@` 成员补全 | 有 | 没有 |
| 把频道或消息附带到下次提问 | 有 | 没有。可以让 Claude 调用 `slack_read_messages` |
| 消息附件 | 图片缩略图和文件卡片，点开在系统浏览器里打开 | 桌面版显示最新 6 张 PNG 缩略图，其他格式和终端只列文件名。都能点开 |

<!-- hosts:begin -->
<!-- 由 scripts/gen-docs.mjs 根据宿主档案（src/hosts/*.mjs）生成。改档案后运行 npm run gen:docs。 -->

### 入口和面板

| 客户端 | 插件包 | 怎么打开面板 | 面板形式 |
| --- | --- | --- | --- |
| ChatGPT 桌面版 / Codex | [`plugins/slack-sidebar`](./plugins/slack-sidebar/plugin.json) | 对话右侧 **Show Tabs → Slack Sidebar App**，或让模型打开 | MCP App（React），`thread` 入口 |
| Claude Code（终端和 Claude 桌面版的 Code 标签页） | [`plugins/claude/slack-sidebar`](./plugins/claude/slack-sidebar/.claude-plugin/plugin.json) | 点输入框上方 Slack 状态栏右侧的图标，或输入 `/slack-sidebar:slack-sidebar` | 原生面板（Claude Code mod） |
| Antigravity | 构建生成 `plugins/antigravity/slack-sidebar`，源清单为 [`plugin.json`](./plugin.json) | 右侧边栏 **`+` → Slack Sidebar App**，或让 Agent 打开 | MCP App，`aux_pane` 入口 |

### 会话、同步和通知

| 客户端 | 怎么认出当前对话 | 后台同步 | 面板关闭后怎么通知 | 数据目录 |
| --- | --- | --- | --- | --- |
| ChatGPT / Codex | 每次调用带的 `_meta.threadId` | `managed`：桌面服务托管一个进程 | `codex exec --json resume`，对话忙时进 Codex 队列 | `~/.slack-sidebar/hosts/codex/` |
| Claude Code | 启动 MCP 时的 `CLAUDE_CODE_SESSION_ID` | `embedded`：内嵌在 MCP 进程里 | 会话开着时直接作为一轮对话送入，会话关闭后用 `claude -p` | `~/.slack-sidebar/hosts/claude-code/` |
| Antigravity | 面板租约和 `ANTIGRAVITY_CONVERSATION_ID` | `external`：宿主按 `sidecar.json` 启动 | `agentapi send-message` | `~/.slack-sidebar/hosts/antigravity/` |
<!-- hosts:end -->

## 架构图

**运行时**　三端各自启动同一份 MCP 服务，服务按宿主档案运行。后台轮询器由各宿主用自己的方式启动，和服务共用每个宿主的本机数据。

![运行时架构](./docs/images/architecture-runtime.svg)

**唤醒投递**　轮询器把命中唤醒规则的消息写进 `identity_inbox`。面板在线并且宿主允许面板接收时，由面板认领并送进对话。否则由宿主适配器构造命令，调用宿主 CLI 送进绑定的对话。

![唤醒投递路径](./docs/images/architecture-wakeup.svg)

**代码分层**　两个面板引用同一个共用客户端，它的类型由面板协议生成。MCP 服务和后台轮询器通过宿主注册表读取宿主档案，宿主之间的差异集中在档案里。

![代码分层](./docs/images/architecture-modules.svg)

**打包**　`build-plugin.mjs` 按宿主档案声明的目录和文件，把同一份程序打成三个插件包。`gen-docs.mjs` 读同一份档案，生成上面的三端表格。

![打包与分发](./docs/images/architecture-packaging.svg)

更多细节见[三端架构](./docs/plugin-architecture.md)和[代码导读](./docs/code-map.md)。要接入新的 Agent 产品，见[接入新的宿主](./docs/plugin-architecture.md#接入新的宿主)。

## 快速开始

### 1. 准备

- macOS，Node.js 22.5 或更高版本。程序使用 Node.js 内置的 `node:sqlite`。
- 一个 Slack 工作区。创建 Bot 需要工作区允许安装应用。企业工作区首次可能要管理员批准。
- 至少一个客户端：

| 客户端 | 需要 |
| --- | --- |
| ChatGPT 桌面版 / Codex | 支持本地插件的 ChatGPT 桌面版，和 `codex` 命令 |
| Claude Code | Claude Code 2.1.345 或更高版本，终端版或 Claude 桌面版的 Code 标签页都可以 |
| Antigravity | Google Antigravity，和 `agy` 命令 |

取得代码并构建插件。插件运行时直接读取这个目录，所以装好后不要移动或删除它：

```sh
git clone https://github.com/yuec/slack-sidebar.git
cd slack-sidebar
npm ci
npm run build:plugin
```

### 2. 安装到客户端

按你用的客户端选一节：

- [ChatGPT 桌面版 / Codex](#在-chatgpt-桌面版安装)
- [Claude Code](#在-claude-code-安装)
- [Antigravity](#在-antigravity-安装和使用)

### 3. 接入 Slack 身份（各端相同）

第一次打开面板时，按面板提示选一条路径。凭证只交给本机的插件服务，不要粘贴到聊天里。

| 路径 | 适合 | 步骤 |
| --- | --- | --- |
| 创建专用 Bot（推荐） | 给这个对话一个独立的 Bot | 1. 授权一次 Slack App 配置令牌：在 [api.slack.com/apps](https://api.slack.com/apps) 页面底部的 Your App Configuration Tokens 点 Generate Token，复制 Refresh Token（`xoxe-1-` 开头）。2. 填 Bot 英文名，创建后在系统默认浏览器里点 Allow。3. 选一个公开频道加入，或在 Slack 里用 `/invite @Bot名` 邀请它进私有频道 |
| 使用已有 Bot | 工作区里已有 Bot Token | 提供 `xoxb-` 开头的 Bot Token，面板会直接绑定这个 Bot |
| 真人账号登录 | 要读写私信和群聊 | 点“用 Slack 账号登录”，在浏览器里授权。授权页提示 `Invalid client_id` 时，见 [Fork / 自托管可选环境变量](#fork--自托管可选环境变量一般用户无需配置) |

配置令牌只需要授权一次，以后创建 Bot 只填英文名。Claude Code 的面板从剪贴板读取令牌，令牌不会显示在面板上。

### 4. 日常使用

- 在面板里看频道、读 Thread、发消息和回复。
- 有人 @ 绑定的身份时，通知会送进绑定的对话。是否回复 Slack 由你决定。
- 在面板设置里调整频道星标和静音、监听范围和唤醒规则。也可以直接让模型改，例如“把 #random 静音”。
- 更多操作见[日常使用指南](#日常使用指南)。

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

三个插件均提供 16 个模型工具。侧栏专用的 `app_*` 操作单独统计。

## 在 ChatGPT 桌面版安装

### 前置条件

- 支持本地插件的 ChatGPT 桌面版。
- `codex` 命令。终端里没有这个命令时，可以用 ChatGPT 桌面版自带的 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex` 代替下面命令里的 `codex`。
- 已按[准备](#1-准备)构建插件。

### 安装

在仓库根目录执行：

```sh
codex plugin marketplace add "$PWD"
codex plugin add slack-sidebar@slack-sidebar-local
codex plugin list --marketplace slack-sidebar-local
```

在 **插件 → Slack Sidebar App · 本机** 中确认 **Slack Sidebar App** 已启用。如果列表还没刷新，重启 ChatGPT。

### 打开面板和接入身份

1. 在对话右侧点 **Show Tabs → Slack Sidebar App**，或在聊天里让模型打开 Slack 侧栏。
2. 第一次打开时，按[接入 Slack 身份](#3-接入-slack-身份各端相同)选一条路径，在系统默认浏览器里完成授权。
3. 授权后，面板自动绑定到当前对话。

### 验证

```sh
node src/cli/index.mjs doctor --host codex
```

`lock` 和 `heartbeat` 显示后台轮询进程是否在运行。`Host binaries` 一节显示后台唤醒要用的 `codex` 在哪里。

### 运行方式

- **首次授权**　选择已有身份，或在侧栏配置 App Factory 后创建 Bot。本人在系统默认浏览器中完成授权。中断后可在原对话用相同名称重试。启动浏览器失败时可手动复制链接。
- **对话绑定**　使用宿主传入的 thread ID 保存身份和投递目标。其他对话可单独创建和授权 Bot。转移已绑定的身份需要确认接管。只有宿主提供 thread ID 时才会自动绑定。
- **切换对话**　桌面服务运行期间，多个面板共享一个后台监听进程。关闭面板仍可同步。禁用本机插件或退出桌面服务会停止托管监听。另行启动的独立守护进程由启动者管理。
- **后台唤醒**　已绑定的 Codex 对话由后台统一投递，关闭侧栏或切走对话也会继续监听。Sidecar 在绑定项目的目录中执行 `codex exec --json resume`。设置中指定的工作目录优先，否则通过 `thread/read` 获取。`codex exec` 默认只在 Git 仓库里运行。目录已在 Codex 里设为受信任（`~/.codex/config.toml` 的 `trust_level = "trusted"`）时自动加 `--skip-git-repo-check`，其他目录仍要求 Git 仓库，或在设置里打开「跳过 Git 仓库检查」。
- **后台唤醒时发消息不询问**　`codex exec` 没有人能点确认，会直接取消需要确认的调用。所以插件只为这一次运行放行 `slack_send_message`，文字和附件都能直接发出。撤回消息、改设置等其他工具仍按你自己的审批规则处理。对话忙时，通知进入 Codex 队列，由桌面版按那个对话的审批设置处理。不想放行时，在 `~/.codex/config.toml` 里写上下面两行，插件就不再覆盖：

  ```toml
  [plugins."slack-sidebar@slack-sidebar-local".mcp_servers.slack-sidebar.tools.slack_send_message]
  approval_mode = "prompt"
  ```

- **已有对话正在运行**　如果 Codex 在开始新回合前报告该对话已有写入进程，后台会通过本机 Codex 的 `thread/queue/add` 排队。对话空闲时会自动处理，忙碌时会等当前回合结束。无需重复发送。该路径依赖本机 Codex 支持实验性队列接口。
- **投递记录**　`queued` 表示队列已接收，`started` 表示已在绑定对话中找到对应回合，`sent` 表示已确认回合完成。超过等待时间仍未确认会显示 `unconfirmed` 并保留原记录。唤醒不会自动向 Slack 发回执。
- **配置**　插件管理本地 `slack-sidebar` MCP，ChatGPT 独立使用 `~/.slack-sidebar/hosts/codex/`。无需另外添加 MCP 服务。

### 升级和卸载

更新代码后重新构建，再执行一次安装命令，然后重开面板：

```sh
npm run build:plugin
codex plugin add slack-sidebar@slack-sidebar-local
```

卸载用插件管理，或执行下面的命令。卸载会保留本机配置和 Slack 工作区里的应用。

```sh
codex plugin remove slack-sidebar@slack-sidebar-local
```

### 常见问题

- **Show Tabs 提示 `unknown MCP server 'slack-sidebar'`**　先在同一项目的新工作对话中打开 Slack。已经运行的旧对话可能还在用安装前的工具列表。保存工作后完全退出并重新打开 ChatGPT，旧对话就会重新加载配置。不需要添加第二份 MCP。
- **`doctor` 里的 `last panel bootstrap`**　它记录最近一次面板请求的版本、服务进程、显示模式和会话范围，但不能证明面板仍然可见。未授权时显示 `idle_no_identity`。

[插件清单](./plugins/slack-sidebar/plugin.json) · [本机插件市场](./.agents/plugins/marketplace.json)

## 在 Claude Code 安装

适用于终端里的 Claude Code，也适用于 Claude 桌面版的 Code 标签页。

### 前置条件

- Claude Code 2.1.345 或更高版本。原生面板在 2.1.345 上验证过。2.1.330 缺少面板用到的进程接口（`$.process.open`），面板无法正常工作。用 `claude --version` 查看版本。
- `claude` 命令。终端里没有这个命令时，有两个办法：在 Code 标签页里让 Claude 执行下面的命令，或者用 Claude 桌面版自带的可执行文件。桌面版的每个配置目录（`Claude`、`Claude-2` 等）各下载一份，路径是 `~/Library/Application Support/<配置目录>/claude-code/<版本>/<构建>/claude.app/Contents/MacOS/claude`，选版本号最大的那一份。
- 已按[准备](#1-准备)构建插件。

### 安装

在仓库根目录执行：

```sh
claude plugin marketplace add "$PWD/plugins/claude" --scope user
claude plugin install slack-sidebar@slack-sidebar-local --scope user
claude plugin details slack-sidebar@slack-sidebar-local
```

安装后重启 Claude Code。Claude 桌面版要用 `Cmd+Q` 完全退出再打开。插件包含 MCP 服务、7 个技能和一个原生面板。

### 验证

```sh
node src/cli/index.mjs doctor --host claude-code
```

至少一个 Claude Code 会话开着时，`lock` 显示 `source=embedded`。`Host binaries` 一节显示会话关闭后唤醒要用的 `claude` 在哪里和它的版本。

### 打开面板

- **输入框上方的状态栏**　显示 Slack 绑定状态。圆点颜色：绿色表示已绑定，黄色表示等待浏览器授权或需要重新授权，灰色表示未绑定，红色表示连接失败。圆点后面是绑定的身份，太长时用省略号截断。点右侧图标打开或收起面板。
- **命令**　输入 `/slack-sidebar:slack-sidebar`，或直接让 Claude 打开 Slack 侧栏。
- Code 标签页里的 MCP App 小组件不能调用插件工具，所以 Claude Code 用原生面板代替 React 面板。终端版用文字控件显示同一个面板。

### 面板里能做什么

- **未绑定时**　选身份池里已有的身份，创建并授权 Bot，或用真人账号登录。见[接入 Slack 身份](#3-接入-slack-身份各端相同)。
- **顶部工具条**　显示当前频道和绑定的身份。Bot 加入多个频道时，工具条上出现频道切换。右侧是刷新和设置图标。
- **消息**　同一个人连续发的消息合在一组。点“N 条回复”打开 Thread 卡片，在卡片里回复，点右上角的关闭图标返回频道。
- **输入框**　固定在面板底部，按 `Enter` 发送。
- **设置**　点工具条的设置图标。可以给频道加星标或静音，让 Bot 加入其他公开频道或退出频道，调整唤醒开关、监听范围、@ 别名、触发关键词、熔断跳数、冷却时间和轮询间隔，也可以解除绑定。

### 会话和后台

- 绑定跟随 Claude Code 启动 MCP 时提供的 `CLAUDE_CODE_SESSION_ID`。若 `/clear` 后出现会话变更提示，重新连接该 MCP。
- 会话已绑定身份时，关闭面板后仍在后台同步。有人 @ 这个身份时，通知作为一轮新对话送进当前会话。
- 至少一个该插件的 MCP 服务在运行时，内嵌轮询器持续同步。此客户端单独使用 `~/.slack-sidebar/hosts/claude-code/`，不复制其他客户端的授权。
- 会话关闭后，插件用 `claude -p --resume` 唤醒它。这个命令行要自己登录过，只在 Claude 桌面版里登录不一定够。没有登录时，后台唤醒会失败，原因是 `Not logged in · Please run /login`。
- 后台唤醒的默认权限模式是 `dontAsk`。这时没有人能点确认，所以插件用 `--allowedTools` 放行五个工具：读取用的 `slack_read_messages`、`slack_read_thread`、`slack_read_file`、`slack_search_messages`，以及发送用的 `slack_send_message`，文字和附件都能直接发出。其他需要确认的工具仍会被拒绝。不想放行时，把权限模式改成 `plan`，后台唤醒就只读不发。如果想让所有会话都不能发，在 Claude Code 的 `permissions.deny` 里加上 `mcp__plugin_slack-sidebar_slack-sidebar__slack_send_message`。

### 升级和卸载

插件从本地文件夹市场 `plugins/claude` 安装，运行时直接读取仓库里的 `plugins/claude/slack-sidebar`。更新代码后运行：

```sh
npm run build:plugin
```

然后在 Claude Code 的输入框里发送 `/reload-plugins`，面板会换成新版。这条命令不会重启已经在运行的 MCP 服务，所以发消息的工具和后台唤醒要等你重启 Claude Code 后才换成新版。卸载：

```sh
claude plugin uninstall slack-sidebar@slack-sidebar-local --scope user
```

卸载会保留 `~/.slack-sidebar/hosts/claude-code/` 里的授权和绑定。

### 常见问题

- **输入框上方没有 Slack 状态栏**　先用 `claude --version` 确认版本不低于 2.1.345，再确认 `claude plugin details slack-sidebar@slack-sidebar-local` 显示插件已启用。新装的插件要重启 Claude Code 后才加载。
- **改了代码，面板还是旧的**　先运行 `npm run build:plugin`，再在输入框发送 `/reload-plugins`。
- **提示 Claude 会话已变更**　`/clear` 后会话 ID 变了，而 MCP 进程还记着启动时的 ID。重新连接这个插件的 MCP，或新开一个会话。

[Claude 插件清单](./plugins/claude/slack-sidebar/.claude-plugin/plugin.json) · [Claude 本地插件市场](./plugins/claude/.claude-plugin/marketplace.json) · [原生面板源码](./plugins/claude/slack-sidebar/hooks/pane.tsx)

## 在 Antigravity 安装和使用

### 前置条件

- Google Antigravity。
- `agy` 命令。没有加入 PATH 时，安装脚本会查找 `~/.gemini/bin/agy`。
- 后台唤醒要用的 `agentapi`。程序先看 `SLACK_SIDEBAR_AGENTAPI_BIN`，再找 `~/.gemini/antigravity/bin/agentapi`，最后找 PATH。
- Node.js 22.5 或更高版本。

### 安装和升级

在仓库根目录执行下面的命令。首次安装和以后升级用同一个命令，它会先构建插件包：

```sh
npm run install:antigravity
```

安装脚本先严格校验安装包，再用 Antigravity 的插件命令重新加载 Slack Sidebar，并保留原来的启用状态。覆盖相同版本时也会重新建立 MCP 连接。宿主退出或安装目录被替换时，旧的 MCP、监听进程和等待锁的进程会自行退出。关闭单个面板不影响监听。

原生 Sidecar 负责轮询，MCP 使用 `external` 模式。授权、会话绑定和消息存放在 `~/.slack-sidebar/hosts/antigravity/`，独立于安装目录。项目源码应放在插件安装目录之外。

### 验证

```sh
node src/cli/index.mjs doctor --host antigravity
```

`lock` 显示 `source=sidecar` 时，后台轮询器在运行。`Host binaries` 一节显示 `agentapi` 是否找到。

### 一键登录 Slack

1. 在 Antigravity 插件管理中确认启用 **Slack Sidebar App**。
2. 点击 Antigravity 右侧边栏的 **`+`** 号选择 **Slack**（或让 Agent 调用 `open_slack_sidebar`）。
3. 引导页分三步，三个客户端都一样：
   - **第 1 步 授权配置令牌**：只有新建 Bot 需要。保存一次，以后填英文名就能建。只导入已有身份或登录真人账号时，可以跳过。
   - **第 2 步 新建或导入身份**：**新建 Bot** 填英文名。**导入已有** 可以绑定身份池里的身份、粘贴 `xoxb-` 开头的 Bot Token，或者用 Slack 账号登录真人账号。
   - **第 3 步 选择频道**：绑定成功后自动进入这一步。点一个已加入的频道进入。Bot 也可以在这里加入公开频道，或者按提示在 Slack 里把它邀请进私有频道。
4. 需要授权时，在打开的浏览器页面选择工作区并点击 **Allow**（如所在企业开启了应用审批，首次需工作区管理员批准一次）。
5. 解除绑定后再绑定，不管是新建还是导入，都会回到第 3 步重新选频道。

> **关于 Refresh Token 生命周期**：Slack 对开启 PKCE 的公开应用默认启用 Token Rotation（Access Token 约 12 小时自动无感刷新，Refresh Token 最长 30 天有效）。若连续超过 30 天未使用导致凭证失效，侧边栏账号卡片会弹出提示，点击一次 **「切换 / 重新登录」** 即可恢复。

### 停用

在 Antigravity 的插件管理里停用 **Slack Sidebar App**。停用后，宿主不再启动 Sidecar。`~/.slack-sidebar/hosts/antigravity/` 里的授权和绑定会保留。

---

## 核心特性

- **零配置 PKCE 浏览器一键登录**
  - 插件内置已激活 Public Distribution 的公共纯用户 Slack App（`Client ID: 12783570504215.12800166108594`，无 Client Secret），采用标准 RFC-7636 PKCE（`S256`）授权流。
  - 点击登录后，通过零服务端状态的 GitHub Pages 回调页（https://yuec.github.io/slack-sidebar/oauth-callback.html）安全跳转回本机 `127.0.0.1` 回环端口完成换票，Token 全程仅保存在本机。
- **令牌静默续期和 3 秒同步**
  - 内置跨进程 SQLite 事务锁（`oauth_refresh_lock`），Sidecar 与 MCP Server 并发请求时安全完成单次 Refresh Token 轮换（Access Token 约 12 小时过期前自动静默刷新；Refresh Token 有效期 30 天，到期后侧边栏直接提示一键重新登录）。
  - 轮询默认每 **3 秒** 一轮，可设为 3 到 60 秒。Bot 默认监听所有已加入且未静音的频道，真人账号默认只监听当前频道和星标频道。私信只对真人账号开放。
- **React 面板的交互体验（ChatGPT、Antigravity）**　Claude Code 的原生面板只有其中一部分，见[面板功能对比](#面板功能对比)。
  - **频道与私信列表**：支持关键词筛选、未读数角标与星标置顶（Watched）。
  - **Thread 线程面板**：点击回复计数即可打开 Thread 面板独立加载与回复讨论串。
  - **`@` 智能补全与原生通知**：输入 `@` 弹出工作区成员与 `@here` / `@channel` 候选，发送时自动解析为 Slack 原生 `<@USER_ID>` / `<!here>` / `<!channel>`，同时保护代码块与邮箱地址不被误替换。
  - **消息引用（主消息 & Thread）**：悬停消息点击 **「引用」**，会在输入框上方显示引用预览条，发送时自动格式化为 Slack 引用块（`> *作者*：...`）。
  - **本人消息撤回**：悬停自己发送的消息点击 **「撤回」** -> 内联 **「确认撤回?」**（3.5 秒自动复位），确认后调用 Slack `chat.delete` 删除并同步清理本地缓存。
  - **输入法组合态防误触**：内置 `compositionstart` / `compositionend` 与 `isComposing` / `keyCode === 229` 防护，修复切换中英文或输入法候选上屏时按 `Enter` 误发送的问题。
- **与对话协同**
  - **附带上下文**：React 面板的 **「附带」** 把当前频道、Thread 或单条消息附到下次提问里。
  - **消息附件**　消息、读取结果和通知都列出附件的名称、类型、大小和 `file_id`。模型用 `slack_read_file` 读取内容，做法和 Slack 官方 MCP 服务一致。读取和缩略图需要 `files:read` 权限，见[附件权限](#附件权限)。
  - **发送附件**　一条消息可以带文字和最多 10 个文件，也能发到 Thread。React 面板由你选择或粘贴文件，合计不超过 10 MB。模型用 `slack_send_message` 的 `filePaths` 给出本机文件的绝对路径，合计不超过 50 MB。有一个文件没传上去，整条消息都不会发出。撤回消息时，随它上传的文件也从 Slack 删除，已经分享到别处的除外。发送需要 `files:write` 权限。
  - **消息通知**　按身份配置提及、关键词或全部消息规则。真人账号还可以开启私信提醒。面板在线并且宿主允许时，由面板把通知送进对话。否则由后台调用宿主 CLI：ChatGPT 用 `codex exec --json resume`，Claude Code 用 `claude -p --resume`，Antigravity 用 `agentapi send-message`。见[唤醒投递路径](#架构图)。后台唤醒时，ChatGPT 和 Claude Code 的模型可以直接发 Slack 消息，不再询问。Antigravity 按它自己的权限设置处理。

---

## 架构与 OAuth PKCE 安全流程

### 运行架构

见上文[架构图](#架构图)。三端启动同一份 MCP 服务，后台轮询器按宿主以 `managed`、`embedded` 或 `external` 方式运行，各宿主的数据目录互相独立。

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

### 对模型暴露的 MCP 工具（16 个）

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
| `slack_read_file` | 按 `file_id` 读取消息附件：图片和文本直接返回，其他文件存到本机并返回路径，超过 10 MB 的不下载 |
| `slack_search_messages` | 搜索本地 SQLite 实时缓存，或当 `useSlackApi=true` 时调用 Slack `search.messages` API |
| `slack_send_message` | 以本人身份发送频道消息或 Thread 回复（支持 `@` 提及自动解析、可选 `quoteTs` 引用消息，以及用 `filePaths` 附带本机文件） |
| `slack_delete_message` | 撤回或删除本人发送的 Slack 消息或 Thread 回复（调用 `chat.delete` 并同步本地缓存，随消息上传的附件一起删除） |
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

### 附件权限

读取附件内容和显示缩略图需要 `files:read`，发送附件需要 `files:write`。新授权的身份自带这两个权限。之前授权的身份要补一次：

- 真人账号和 App Factory 创建的 Bot：在面板的 **设置** 里点 **重新授权**，面板提示缺权限时也有这个按钮。Bot 的 Slack App 会先由 App Factory 补上缺的权限，Slack 再按新权限授权。
- 粘贴 `xoxb-` Token 接入的 Bot：点 **补上权限**，见[给粘贴 Token 的 Bot 补权限](#给粘贴-token-的-bot-补权限)。

没有 `files:read` 时，附件仍然列出名称和链接，只是读不到内容。没有 `files:write` 时，带附件的消息整条都不会发出。

模型发送附件时，文件由插件的服务进程读取，不受宿主沙箱限制。所以插件会先检查文件，拒绝发送这几类：

- 名字或所在文件夹通常存放凭证的文件，例如 `.env`、`id_ed25519`、`.ssh/` 和 `.aws/` 里的文件。软链接按它指向的文件判断。
- 内容里有 Slack Token、私钥、GitHub Token、API Key 或 AWS 密钥的文本文件。
- 插件自己的数据，也就是 `~/.slack-sidebar/`。从 Slack 读取后存下的附件可以再发。

这个检查只认常见的凭证，不能代替你确认要发的文件。你自己在面板里选的文件不做这项检查。

### 退出频道

在面板顶栏点 **退出频道**（Claude Code 面板在 **设置** 的频道列表里），确认后 Bot 会离开这个频道。Bot 退出公开频道需要 `channels:manage`，退出私有频道需要 `groups:write`。新建的 Bot 自带这两个权限。之前建的 Bot 第一次退出时，面板会提示补授权：

- App Factory 创建的 Bot：点提示里的 **重新授权**。App Factory 会先给它的 Slack App 补上这两个权限。
- 粘贴 `xoxb-` Token 接入的 Bot：点提示里的 **补上权限**，见[给粘贴 Token 的 Bot 补权限](#给粘贴-token-的-bot-补权限)。

真人账号不在面板里退出频道，因为登录时没有申请退出所需的权限。在 Slack 的这个频道里发送 `/leave` 即可。退出后，频道会从面板里消失。

### 给粘贴 Token 的 Bot 补权限

Slack 在安装应用时就定下 Token 的权限，重新导入同一个 Token 不会改变它。面板在导入时和打开设置时检查 Token 缺哪些权限。缺权限不影响绑定和其他功能，面板只列出这个 Bot 还不能做什么。

点 **补上权限** 后，插件用一个**管理应用**替你重新安装：

1. 第一次使用时，插件用已保存的 Slack 配置令牌创建管理应用 `Slack Sidebar Manager <host>`，并在系统默认浏览器打开它的授权页。没有配置令牌，或者配置令牌已失效时，面板会请你粘贴一个。
2. 在授权页点一次 **Allow**。
3. 管理应用接管这个 Bot 的 Slack App，加上缺的权限，再重新安装。App 原有的配置保持不变。
4. 面板每 5 秒检查一次，最多 10 分钟。权限生效后提示自动消失，图片重新加载。

每个宿主、每个工作区只需要授权一次。以后给其他 Bot 点 **补上权限**，不用再点 Allow。

授权前请了解：

- **接管不能撤销。** Slack 规定一个 App 只能归属一个管理应用，解除后也不能换。
- **归同一个管理应用管的 Bot 共用 Slack 的请求限额。** 监听的频道多时，收消息可能变慢。
- **管理应用的凭证保存在本机的 `config.json` 里。** 它能修改和删除归它管的 App。不要删除这个文件，也不要在 Slack 里删除管理应用，否则已接管的 Bot 以后只能手动重装。

不想让插件接管，就点 **不接管，自己重装**。面板用配置令牌给 App 加上权限，再打开它的 **OAuth & Permissions** 页面，由你点 **Reinstall to Workspace**。配置令牌改不了这个 App 时，提示会列出要在 **Bot Token Scopes** 里加上的权限。装完仍未检测到时，把页面上的 **Bot User OAuth Token** 粘贴到提示里。面板只接受同一个 Bot 的 Token。

工作区要求管理员批准，或者 App 不属于点 Allow 的 Slack 账号时，管理应用不能重新安装它。面板会说明原因，并转到手动重装。

---

## 本机配置

4.0 采用全新配置格式。首次打开面板，在对应客户端内配置 App Factory、添加已有 Bot 或登录真人账号。系统不会扫描其他目录来导入身份。不要在聊天里粘贴凭证。

| 位置 | 内容 |
| --- | --- |
| `~/.slack-sidebar/hosts/<host>/config.json` | `schemaVersion: 4`、`pollIntervalSec`、`appFactory`、`appManagers` 与 `identities[]`。文件权限为 `0600` |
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

- **客户端独立隔离**　每个宿主使用独立数据目录 `~/.slack-sidebar/hosts/<host>/` 和运行锁。Claude Code 内嵌轮询，ChatGPT 使用托管进程，Antigravity 由宿主启动 Sidecar。可通过 `SLACK_SIDEBAR_DATA_DIR` 和 `SLACK_SIDEBAR_RUNTIME_DIR` 自定义目录。目录权限为 `0700`，凭证文件权限为 `0600`。
- **宿主必须写明**　各端插件的启动配置用 `SLACK_SIDEBAR_HOST` 指定宿主，程序没有默认宿主。在终端运行 `node src/cli/index.mjs identity …` 或 `daemon …` 时，要加 `--host <宿主>`，因为每个宿主的数据是分开的。
- **零 Client Secret 设计**：公开 PKCE App 无 Client Secret；GitHub Pages 静态回调页 `docs/oauth-callback.html` 不接触任何 Token，仅将一次性 `code` 与 `state` 转发回本机 `127.0.0.1`。
- **零明文泄漏给模型**：`accessToken` 与 `refreshToken` 永远不会暴露给任何模型工具；`slack_get_config`、`slack_sidecar_status` 与 `slack://config` 仅返回掩码与状态标识。

---

## 本地开发与测试

### 目录结构

```text
slack-sidebar/
├── .agents/plugins/marketplace.json # ChatGPT 本地插件市场
├── plugins/slack-sidebar/           # ChatGPT 插件清单、MCP 启动定义和技能
├── plugins/claude/                  # Claude 本地插件市场和插件（hooks/pane.tsx 是 Claude Code 原生面板）
├── plugins/antigravity/             # 构建生成的原生插件
├── skills/                          # 三端共用的 7 个技能及展示信息
├── plugin.json                      # Antigravity 插件元信息
├── mcp_config.json                  # MCP Server 启动定义
├── sidecars/realtime/sidecar.json   # 后台轮询与唤醒 Sidecar 定义
├── components.json                  # shadcn/ui 配置（New York 风格）
├── vite.config.ts                   # Vite + Tailwind CSS v4 IIFE 构建配置
├── tsconfig.json                    # 前端 TypeScript 严格类型检查配置
├── docs/oauth-callback.html         # GitHub Pages 静态 HTTPS OAuth 回调转发页
├── docs/images/                     # 架构图（运行时、唤醒投递、代码分层、打包）
├── slack-app-manifest.yaml          # 参考 Public PKCE Slack App Manifest 模板
├── assets/logo.svg                  # 插件图标
├── rules/AGENTS.md                  # 常驻唤醒处理规范（避免在聊天中重复灌水提示词）
├── scripts/build-ui.mjs             # Vite 构建并内联生成单文件 dist/app.html
├── scripts/build-plugin.mjs         # 按宿主档案打包三个插件，并核对协议类型和技能
├── scripts/check-skills.mjs         # 按每个宿主核对技能和模型工具
├── scripts/gen-protocol-types.mjs   # 从面板协议生成 src/client/protocol.d.ts
├── scripts/gen-docs.mjs             # 从宿主档案生成 README 的三端表格
├── scripts/install-antigravity.mjs  # 安装或升级 Antigravity 插件
├── scripts/test-mod.mjs             # 在 Claude Code 的 mod 测试器里跑原生面板测试
├── src/
│   ├── hosts/                       # 宿主档案（每个宿主一个文件）、注册表和插件启停检查
│   ├── server/mcp-server.mjs        # MCP Server 入口：加载资源和工具，启动 stdio 与轮询器
│   ├── server/context.mjs           # 宿主档案、OAuth 会话、registerTool
│   ├── server/state.mjs             # 身份与频道解析、面板初始状态
│   ├── server/resources.mjs         # UI 资源与 slack:// 资源
│   ├── server/tools/                # 按领域划分的模型工具和面板工具
│   ├── server/thread-context.mjs    # 对话身份和 OAuth 会话
│   ├── server/register-tool.mjs     # 工具注册：对话上下文、身份与频道检查、协议校验
│   ├── protocol/panel.mjs           # 面板协议（zod）
│   ├── client/                      # 两个面板共用：生成的协议类型 protocol.d.ts、调用签名和辅助函数
│   ├── sidecar/realtime-sidecar.mjs # 后台 Sidecar（Token 自动续期 / 轮询 / 唤醒分发）
│   ├── shared/                      # config / db / oauth / slack-api / wakeup-matcher
│   └── ui/                          # React 19 + TypeScript + shadcn/ui + AI Elements 前端源码（MessageScroller / Message / Bubble / Marker / InputGroup / Attachment / Item / Empty）
├── test/smoke.test.mjs              # 核心功能与多宿主回归测试
├── test/hosts.test.mjs              # 宿主档案一致性检查
├── test/protocol.test.mjs           # 面板协议检查
├── test/mod/pane.test.tsx           # Claude Code 原生面板测试（npm run test:mod）
├── test/codex-plugin.test.mjs       # ChatGPT 插件隔离安装与对话切换
└── test/desktop-plugin.test.mjs     # Claude Code、Antigravity 及三端一致性检查
```

### 常用命令

```bash
# 1. 类型检查与构建单文件侧边栏前端（生成 dist/app.html）
npm run typecheck
npm run build

# 2. 运行核心功能与多宿主回归测试（含宿主档案、面板协议校验）
npm run check:skills  # 单独核对源码中的技能与三种 MCP 运行模式
npm test

# 3. 重新打包并在临时目录中验证插件。需有 codex，未安装的 claude 和 agy 会跳过相应 CLI 测试
npm run test:plugin

# 4. 在 Claude Code 的模组测试器里运行原生面板测试（需要 Claude Code 2.1.345 或更高版本，没有时跳过）
npm run test:mod

# 修改面板协议（src/protocol/panel.mjs）或面板工具的参数后，重新生成两个面板共用的类型
npm run gen:protocol

# 修改宿主档案（src/hosts/*.mjs）后，重新生成 README 的三端表格
npm run gen:docs
```

更新已安装版本时先运行 `npm run build:plugin`，再按客户端加载新版：

| 客户端 | 加载新版 |
| --- | --- |
| ChatGPT / Codex | 重新执行 `codex plugin add slack-sidebar@slack-sidebar-local`，重开面板 |
| Claude Code | 在输入框发送 `/reload-plugins` 更新面板，重启 Claude Code 更新工具和后台唤醒 |
| Antigravity | 重新运行 `npm run install:antigravity` |

若旧 MCP 进程仍在运行，刷新 MCP 或重启客户端。

---

## License

本项目采用 [MIT License](./LICENSE) 开源许可。
