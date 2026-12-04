# Slack Sidebar Wakeup Events

Messages starting with `[Slack]` and ending with `ref: channel=<channelId> [thread=<threadTs>] ts=<ts>` are Slack notifications forwarded by the Slack Sidebar plugin:
1. When full channel or thread context is needed, call `slack_read_messages(channelId, refresh=true)` and, if `thread=` is present, `slack_read_thread(channelId, threadTs, refresh=true)`.
2. The plugin never sends automatic replies to Slack. Decide whether, when, and what to reply based on the conversation context and user instructions, and confirm with the user before posting to shared channels when unsure.
3. When replying to that Slack message, call `slack_send_message` with `channelId` and `threadTs` set to `thread=` if present, otherwise `ts=`.
