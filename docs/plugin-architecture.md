# Slack Sidebar 插件方案对比

三个客户端使用独立的插件包。[构建脚本](../scripts/build-plugin.mjs) 只编译一次 MCP 服务和后台进程，把同一份程序、React 面板与 7 个技能复制到各包。Claude 包另带一个 Claude Code 原生面板。各客户端独立管理凭证、会话绑定和进程。

![运行时架构](./images/architecture-runtime.svg)

![唤醒投递路径](./images/architecture-wakeup.svg)

![代码分层](./images/architecture-modules.svg)

![打包与分发](./images/architecture-packaging.svg)

安装与升级步骤见 [README](../README.md)。OpenAI 的原始规范见[插件架构](https://developers.openai.com/plugins/concepts/plugins)和[插件打包指南](https://developers.openai.com/plugins/build/plugins)。

## 怎么选方案

| 方案 | 适用场景 | 对 Slack Sidebar 的影响 |
| --- | --- | --- |
| Skill 配合已有工具 | 用户已经接入 Slack，只想按团队模板整理日报或拟回复 | 可复用现有授权范围。还需另行提供自建 Bot 管理、侧栏和持续监听 |
| 直接注册 MCP 服务 | 本地开发、排查工具调用、只支持 MCP 的客户端 | 可保留工具与交互界面。安装和更新由用户管理，工作流程说明需单独提供 |
| 插件内置 Skill、MCP 和界面，另有后台进程 | 每个对话绑定不同 Bot，离开对话后仍同步 | 本项目采用。插件负责分发，MCP 提供工具和界面，监听进程的生命周期由宿主决定 |

## ChatGPT 中的 App 指什么

| 名称 | 负责什么 | Slack 示例 |
| --- | --- | --- |
| Plugin | 安装、管理、分发一组能力 | 在本机插件目录安装 Slack Sidebar |
| Skill | 让模型按步骤完成任务，可附脚本、示例和模板 | 先确认当前对话的 Bot，再总结未读，对外发送前核对目标 |
| Connected App | 把外部服务的数据和操作接入 ChatGPT，按需连接账号 | ChatGPT 提供的 Slack 账号连接 |
| MCP / MCP Server | MCP 规定客户端与服务如何通信，服务实现工具和资源 | 查询当前身份、取频道记录、调用 Slack API |
| MCP App | 通过 MCP 提供嵌入宿主的交互界面 | 选择 Bot、查看频道、操作授权的 React 面板 |
| Sidecar | 本项目的独立后台工作进程 | 即便面板已经关闭，仍可同步消息和处理待投递事件 |

一个插件可以仅含 Skill，也可以使用多个已连接应用。安装插件与授权外部账号是两个步骤。本项目在本机 MCP 服务中管理 Slack Bot 的 OAuth，不依赖用户另行安装 ChatGPT 目录里的 Slack 集成。Slack 工作区中为 Bot 创建的 Slack App 也有自己的授权记录。参见 [OpenAI 插件与应用说明](https://help.openai.com/en/articles/20001256-plugins-in-chatgpt)、[已连接应用](https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt)和 [MCP Apps 界面文档](https://developers.openai.com/plugins/build/chatgpt-ui)。

## 每个宿主保留哪些文件

| 宿主 | 插件入口和运行模式 |
| --- | --- |
| ChatGPT 桌面版 / Codex | 已有[插件清单](../plugins/slack-sidebar/plugin.json)、[服务配置](../plugins/slack-sidebar/mcp.json)和 [Skill](../skills/slack-sidebar/SKILL.md)。对话侧栏使用 `thread` 入口，多个对话共用一个本机监听进程。[OpenAI 对话入口规范](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#thread-entrypoint) |
| Claude Code | [本地市场](../plugins/claude/.claude-plugin/marketplace.json) 分发[插件](../plugins/claude/slack-sidebar/.claude-plugin/plugin.json)，[服务定义](../plugins/claude/slack-sidebar/.mcp.json) 使用 `${CLAUDE_PLUGIN_ROOT}`。MCP 进程内嵌轮询器，由进程锁协调接替。[hooks.json](../plugins/claude/slack-sidebar/hooks/hooks.json) 加载[原生面板](../plugins/claude/slack-sidebar/hooks/pane.tsx)，[状态契约](../plugins/claude/slack-sidebar/types/index.d.ts) 由清单的 `types` 字段声明。参见 [Claude Code 插件结构](https://code.claude.com/docs/en/plugins/manifest-reference) |
| Antigravity Desktop | 保留根目录 [plugin.json](../plugin.json)、[mcp_config.json](../mcp_config.json)、[现有 Skill](../skills/slack-sidebar/SKILL.md) 和 [sidecar.json](../sidecars/realtime/sidecar.json)。沿用 `aux_pane` 入口，由宿主管理后台进程。参见 Google 的[插件规范](https://antigravity.google/docs/build-plugins/)、[面板入口](https://antigravity.google/docs/mcp-apps/)和[后台进程规范](https://antigravity.google/docs/sidecars/) |

## 会话和监听的边界

- **ChatGPT**　[会话上下文](../src/server/thread-context.mjs) 从每次调用的 `_meta.threadId` 选择身份。同一个桌面服务下的多个对话共享一个监听进程。短暂关闭所有面板后仍能同步，禁用插件或退出服务后停止。
- **Claude Code**　从 MCP 进程启动时的 [`CLAUDE_CODE_SESSION_ID`](https://code.claude.com/docs/en/env-vars) 读取会话。若 `/clear` 后 ID 已变化，重新连接插件以取得新 ID。关闭最后一个 MCP 进程会停止内嵌轮询。Code 标签页里的 MCP App 小组件不能调用工具，所以界面是[原生面板](../plugins/claude/slack-sidebar/hooks/pane.tsx)：输入框上方一行状态栏，加一个侧边面板。面板在会话开始时另起一个 MCP 服务子进程（`SLACK_SIDEBAR_POLL_MODE=disabled`），通过同一组 `app_*` 接口读写。会话已绑定时，面板关闭后子进程继续续租，唤醒以一轮新对话送入当前会话。插件从文件夹市场读取，改完面板代码后在会话里运行 `/reload-plugins` 即可加载。`/reload-plugins` 不会重启已经在运行的 MCP 服务，改了服务端代码要重启 Claude Code。
- **Antigravity**　原生面板继续用租约选择身份。持久绑定保存在身份配置里，原生 Sidecar 独立运行。安装包不包含本机身份数据。所有身份从各自客户端的授权流程创建。

## 接入新的宿主

一个宿主就是一份宿主档案。档案的字段说明写在 [registry.mjs](../src/hosts/registry.mjs) 顶部的注释里。宿主没有默认值：插件的 MCP 启动定义必须设 `SLACK_SIDEBAR_HOST`，没设时服务直接报错退出。

1. 新建 `src/hosts/<id>.mjs`。声明 `id`、`session`、`pollMode`、`panel`、`binary`、`options`、`package`、`docs` 和 `capabilities`，并实现 `buildInvocation`、`parseOutput` 和 `buildUiToolMeta`。
   - `binary` 写宿主 CLI 的命令名、覆盖用的环境变量和候选路径。注册表按同一顺序查找：身份里填的路径、环境变量、PATH、候选路径。
   - `options` 写这个 CLI 自己的投递选项，例如模型、权限模式、沙箱策略。设置页、`slack-sidebar identity bind` 的参数和面板协议都从这里生成。
   - `buildInvocation` 返回后台唤醒要执行的命令、参数、工作目录和标准输入。后台运行没有人能点确认，所以命令要放行 `slack_send_message` 和读取 Slack 消息、附件的工具，并且只放行这些。宿主不询问只读工具时，读取不用另外放行。先在真实的宿主里确认放行生效：有的宿主会接受写错的设置，但不起作用。
2. 在 [src/hosts/index.mjs](../src/hosts/index.mjs) 里注册这个档案。
3. 在档案的 `package.dir` 下放宿主要的插件清单和 MCP 启动定义，并用 `package.mcpConfig` 指向启动定义。启动定义的环境变量里设 `SLACK_SIDEBAR_HOST=<id>`，`SLACK_SIDEBAR_POLL_MODE` 和档案的 `pollMode` 一致。宿主的插件市场另有要求时，写在 `package.check` 里。
4. 运行 `npm run gen:docs`、`npm run gen:protocol`、`npm run build:plugin` 和 `npm test`。

`build:plugin` 会核对每个包的名称、版本和启动定义里的宿主。[宿主一致性测试](../test/hosts.test.mjs)会对新宿主跑同一组检查，包括 CLI 查找顺序和构建产物是否都被 `.gitignore` 忽略。包目录沿用 `plugins/<宿主>/slack-sidebar` 时，现有的忽略规则已经覆盖构建产物。

我们用一个虚构的宿主试过这条路。它的会话来自环境变量，轮询器内嵌，面板是 MCP App，后台用 `demo-agent resume <会话> --effort <强度>` 唤醒，并声明了一个“推理强度”选项。改动只有档案文件、`index.mjs` 里的 2 行、插件清单和 MCP 启动定义，三端一览表和面板协议类型由脚本生成。结果如下：

- `build:plugin` 打出第 4 个包，7 个技能和 15 个模型工具都通过核对。`npm test` 的 72 项全部通过。
- 用这个宿主启动的 MCP 服务从环境变量读出会话，提供 MCP App 面板。`slack_bind_conversation` 的说明里自动列出了它的会话环境变量。
- 面板拿到的宿主信息里有它的 CLI 位置和“推理强度”选项。设置页切到这个宿主时，只显示它自己的选项，保存时也只提交这一项。
- 面板按绑定宿主的 CLI 判断能否后台唤醒，不再看 Antigravity 的 `agentapi`。
- `identity bind` 多出 `--effort <low|medium|high>` 参数。后台投递执行了 `demo-agent resume sess-42 --effort high --prompt -`，并把通知从标准输入送进去。

目前还有这些地方不会自动适配：

- 后台唤醒只有“执行一个命令”这一种方式。宿主只能通过 HTTP 接口唤醒时，要先给注册表加一种投递方式。
- 设置页的选项只支持四种类型：枚举、开关、文本列表和文本。
- 技能写着各宿主的打开方式和会话来源，这是写给模型看的操作差异。新宿主的做法不同时，要在技能里补一句。
- 原生面板只有 Claude Code 一种。别的宿主要画原生面板，可以复用 `src/client/` 里的协议类型和辅助函数，但面板本身要另写。

## 维护共用技能

只编辑根目录下的 [skills](../skills/)。每个技能包含 `SKILL.md` 和 `agents/openai.yaml`。面板恢复、身份管理、收件箱、搜索、回复、设置、诊断使用同一份[打包清单](../src/shared/skills.mjs)。不同宿主的操作差异写在对应技能中。

每个面向模型的工具在一个技能的正文中占一条独立的顶层列表项，格式见下方。其他技能可以在正文里引用它。工具名要和 MCP 注册名一致，指引应说明何时使用、必要参数与操作边界。

```markdown
- `slack_read_thread` — Expand a discussion using the channel ID and parent Slack timestamp.
```

运行 `npm run check:skills` 可核对源码。`npm test` 会运行相同检查，`npm run build:plugin` 还会校验打包产物与源文件逐字节一致。[检查脚本](../scripts/check-skills.mjs) 在临时数据目录关闭轮询，按三种宿主模式分别读取 MCP `tools/list`。默认可见和显式包含 `model` 的工具都进入分母。检查会拒绝缺失、重复或失效的工具指引及对侧栏私有接口的引用。覆盖率衡量工具是否有对应指引，具体行为由集成测试验证。

## 验证方式

`npm run test:plugin` 使用临时配置和模拟 Slack 回调。它会在三种运行模式下逐个调用面向模型的工具，把成功调用的工具集合和 `tools/list` 比对。发送、引用、撤回、修改监听规则都使用模拟账号。新增工具时需同时补充技能指引和对应的[调用测试](../test/desktop-plugin.test.mjs)。

Claude Code 原生面板的测试用 `npm run test:mod` 运行。所有测试都打开 `SLACK_SIDEBAR_CHECK_PROTOCOL=1`，面板工具的返回值不符合[面板协议](../src/protocol/panel.mjs)就会失败。

测试还会检查三个包是否提供相同的 UI、服务与技能，验证两个对话的独立授权、切换和恢复，以及 Antigravity 的外部 Sidecar。测试报告中的 CLI 项目仅在本机安装了对应客户端时运行。桌面窗口内的展示效果还需在支持该入口的宿主中验证。
