---
name: slack-sidebar
description: Use when the user asks to open Slack in the sidebar, bind or manage Slack Bot / human account identities, read or summarize their active Slack conversation/channel/DM/thread, search Slack messages, check Slack Realtime Sidecar status or inbox logs, inspect or update Slack Sidebar configuration/muted/watched channels, or send a reply via Slack.
---

# Slack Sidebar & Realtime Sidecar

Use the `slack-sidebar_slack` MCP server tools to interact with Slack sessions under the peer-to-peer multi-identity architecture (`kind: 'bot' | 'user'`), cached in real time by the Sidecar and displayed in the Antigravity side panel.

## Core Workflows

1. **Identity handshake (`[Slack Identity Bound]`)**:
   - Whenever a conversation binds a Slack identity in its right side panel, it receives a local `[Slack Identity Bound]` message containing `identityId`.
   - Read `ANTIGRAVITY_CONVERSATION_ID` (if available) and call `slack_bind_conversation(identityId, conversationId)` once without sending anything to Slack. This allows background `agentapi` wakeups to route to the conversation even after switching tabs.
   - Always pass `identityId` when multiple identities exist in the local pool (`slack_list_identities` lists all configured IDs without exposing secrets).
2. **Read what the user is looking at in the side panel**:
   - Call `slack_get_active_context` (passing `identityId` when known) whenever the user refers to "this Slack conversation", "the channel I have open", or "summarize Slack".
   - If the user asks about a thread, follow up with `slack_read_thread`.
3. **Open or focus the Slack side panel**:
   - Call `open_slack_sidebar` (optionally with `conversationId`, `identityId`, `channelId`, or `threadTs`) to open the side panel. Without arguments, it opens the identity onboarding / pool selector.
4. **Browse or search joined channels/DMs**:
   - Call `slack_list_channels` to discover channels, private groups, and DMs joined by `identityId` (`users.conversations`).
   - Call `slack_read_messages` (`refresh: true` when fresh live Slack history is needed) or `slack_search_messages` (`useSlackApi: true` is supported only for `kind: 'user'`; Bots search the local SQLite cache across their joined channels).
5. **Handle `[Slack -> @Name]` / `[Slack]` wakeup notifications**:
   - When woken by `[Slack -> @Name]` (with `ref: identity=<id> channel=<channelId> [thread=<threadTs>] ts=<ts>`), call `slack_read_messages(identityId, channelId, refresh=true)` and (if `thread=` is present) `slack_read_thread(identityId, channelId, threadTs, refresh=true)` when full context is needed.
   - The plugin never sends automatic replies to Slack. Whether, when, and what to reply is decided by the model based on conversation context and user instructions; pass `identityId`, `channelId`, and `threadTs` (`thread=` if present, otherwise `ts=`) to `slack_send_message`.
6. **Inspect or update configuration, mute, and watched channels**:
   - Call `slack_get_config` (or read `slack://config`) to inspect non-secret configuration values, schema metadata, identity summaries, and capabilities catalog.
   - Call `slack_update_config` to update `pollIntervalSec` (`3..60`), or per-identity `listenScope` (`all_joined` | `active_only`), `aliases`, `enabled`, and `wakeup` rules (`enabled`, `triggerOnMention`, `triggerOnDirectMessage`, `triggerOnAllMessages`, `triggerKeywords`, `maxAutomatedHops`, `cooldownSec`, `autoHandshake`).
   - Call `slack_set_channel_mute` to mute/unmute automatic wakeups on a joined channel, or `slack_set_watch_channel` to star/unstar a channel.
   - **Secret tokens (`accessToken`, `refreshToken`, `clientSecret`, `appFactory.configToken`, `appFactory.configRefreshToken`) are never exposed to or editable by model tools** — direct the user to the side panel onboarding/settings UI (Bot Factory one-click create+authorize, manual YAML manifest + `xoxb-`, or PKCE human login) or `~/.gemini/antigravity/slack-sidebar-data/config.json` (`0600`).
7. **Debug live sync, leases, or inbox delivery**:
   - Call `slack_sidecar_status` to check `Slack Realtime` Sidecar status, `agentapi` availability, identity pool health, and recent `identity_inbox` delivery logs.
8. **Send messages safely**:
   - Confirm target identity (`identityId`), channel, thread (`threadTs`), and message text before posting to shared channels when unsure of the user's intent.
   - Writing `@name`, `@alias`, `@here`, or `@channel` in `slack_send_message` automatically resolves to real Slack `<@USER_ID>`, `<!here>`, and `<!channel>` notifications. Pass `quoteTs` to quote an existing message as a Slack blockquote, or call `slack_delete_message` to recall a message sent by that identity.
