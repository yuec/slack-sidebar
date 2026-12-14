---
name: slack-sidebar
description: Open, focus or restore the Slack Sidebar panel and its last channel or thread in ChatGPT/Codex, Claude or Antigravity. Use for requests like 打开 Slack 侧栏 or 恢复此对话.
allowed-tools: mcp__plugin_slack-sidebar_slack-sidebar__open_slack_sidebar
---

# Slack Sidebar

- `open_slack_sidebar` — Open without arguments to restore this chat's identity and last channel or show the picker. In Claude Desktop chat, wait for the panel to load and pass its returned `slackViewId` to subsequent Slack tools in this chat only.

In ChatGPT/Codex the host supplies the current thread. In Claude Code pass `${CLAUDE_SESSION_ID}` as `conversationId` only if expanded to a verified session ID. In Antigravity use the current `ANTIGRAVITY_CONVERSATION_ID` when available. Never pass a literal placeholder or a Slack timestamp as a host session ID.

For a requested channel or thread, verify the bound identity and membership first. In clients supporting direct focus, supply `channelId` and optional parent `threadTs`. Opening a specific channel can mark it read. If the client only renders text, report that limitation and use the requested read tools.

Use the identity workflow for setup or a missing binding. Opening the panel alone never authorizes a transfer or a Slack post.
