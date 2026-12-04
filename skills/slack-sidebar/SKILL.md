---
name: slack-sidebar
description: Use when the user asks to open Slack in the sidebar, read or summarize their active Slack conversation/channel/DM/thread, search Slack messages, check Slack Realtime Sidecar status or auto-wakeup logs, inspect or update Slack Sidebar configuration/watched channels, or send a reply via Slack.
---

# Slack Sidebar & Realtime Sidecar

Use the `slack-sidebar_slack` MCP server tools to inspect and interact with Slack sessions cached in real time by the Sidecar and displayed in the Antigravity side panel.

## Core Workflows

1. **Read what the user is looking at in the side panel**:
   - Call `slack_get_active_context` first whenever the user refers to "this Slack conversation", "the channel I have open", or "summarize Slack".
   - If the user asks about a thread, follow up with `slack_read_thread`.
2. **Open or focus the Slack side panel**:
   - Call `open_slack_sidebar` (optionally with `channelId` or `threadTs`) when the user wants to view Slack next to the chat.
3. **Search or browse other channels/DMs**:
   - Call `slack_list_channels` to discover channels, private groups, and 1:1/group DMs.
   - Call `slack_read_messages` (`refresh: true` when fresh live Slack history is needed) or `slack_search_messages` (`useSlackApi: true` for workspace-wide search with the signed-in user token).
4. **Inspect or update configuration & watched channels**:
   - Call `slack_get_config` (or read `slack://config`) to inspect all non-secret configuration values, schema metadata, env var overrides, masked token status, watched channels, and capabilities catalog.
   - Call `slack_update_config` to update non-secret settings such as `demoMode`, `pollIntervalSec` (`3..60`, default `3`), and `wakeup` rules (`enabled`, `mode`: `active-pane` | `send-message` | `new-conversation`, `targetConversationId`, `triggerOnSelfMention`, `triggerOnDirectMessage`, `triggerOnAllMessages`, `triggerKeywords`, `watchedChannelsOnly`, `activeChannelOnly`, `cooldownSec`).
   - When `wakeup.mode` is `active-pane`, the right Slack side panel notifies ONLY its owning Antigravity conversation with a compact `[Slack]` notification (`[Slack] #channel [(线程回复)] | sender (HH:mm)` + cleaned message + `ref: channel=<id> [thread=<threadTs>] ts=<ts>`) when the currently selected Slack channel (top-level or thread reply) matches `@me`, `1:1 DM`, all messages, or optional keyword rules. The plugin never auto-replies to Slack on its own.
   - When woken by `[Slack]` (with `ref: channel=... [thread=...] ts=...`), call `slack_read_messages(channelId, refresh=true)` and (if `thread=` is present) `slack_read_thread(channelId, threadTs, refresh=true)` when full context is needed. Whether, when, and what to reply is decided by the model based on conversation context and user instructions; pass `channelId` and `threadTs` (`thread=` if present, otherwise `ts=`) to `slack_send_message`.
   - Call `slack_set_watch_channel` to star/unstar a channel by `channelId` or `channelName`.
   - **Secret tokens (`userToken`, `refreshToken`) are never exposed to or editable by model tools** — direct the user to the side panel's **⚙ 设置** Slack Account card (**「使用 Slack 一键登录」** — zero-setup PKCE browser login with automatic 12h token refresh) or `~/.gemini/antigravity/slack-sidebar-data/config.json` (`0600`).
5. **Debug live sync or auto-wakeup**:
   - Call `slack_sidecar_status` to check whether the `Slack Realtime` Sidecar is running, whether pure user-identity polling (`pollIntervalSec`) is active, whether `authNotice` indicates an expired 30-day refresh token requiring 1-click re-login, and inspect recent `wakeup_log` entries.
6. **Send messages safely**:
   - Whether, when, and what to reply via `slack_send_message` is decided by the model based on the conversation context and user instructions. Confirm target channel, thread (`threadTs`), and message text before posting to shared channels when unsure of the user's intent.
   - Writing `@displayName`, `@username`, `@here`, or `@channel` in `slack_send_message` automatically resolves to real Slack `<@USER_ID>`, `<!here>`, and `<!channel>` notifications. Pass `quoteTs` to quote an existing message as a Slack blockquote, or call `slack_delete_message` to recall a message sent by the user.
