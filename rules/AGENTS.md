# Slack Sidebar Wakeup Events

1. When you receive `[Slack Identity Bound]`, remember the `identityId` for future Slack tool calls, read `ANTIGRAVITY_CONVERSATION_ID` from your runtime environment if available, and call `slack_bind_conversation(identityId, conversationId)` once without posting to Slack.
2. Messages starting with `[Slack -> @Name]` and ending with `ref: identity=<id> channel=<channelId> [thread=<threadTs>] ts=<ts>` are Slack notifications forwarded by the Slack Sidebar plugin:
   - When full channel or thread context is needed, call `slack_read_messages(identityId, channelId, refresh=true)` and, if `thread=` is present, `slack_read_thread(identityId, channelId, threadTs, refresh=true)`.
   - A notification or message may list attached files (`附件：` or `files:`) with `file_id=`. Call `slack_read_file(identityId, fileId)` to read one: images and text come back inline, other files as a saved local path to open with your own file tools.
   - The plugin never sends automatic replies to Slack. Decide whether, when, and what to reply based on the conversation context and user instructions, and confirm with the user before posting to shared channels when unsure.
   - When replying to that Slack message, call `slack_send_message` with `identityId` (from `ref:`), `channelId`, and `threadTs` set to `thread=` if present, otherwise `ts=`.
