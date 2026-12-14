---
name: slack-diagnostics
description: Diagnose Slack Sidebar sync, missing channel messages, stalled automatic wakeups, panel timeouts, Bot bindings or listener health. Use for read-only troubleshooting of 监听、侧栏超时、唤醒失败.
---

# Slack Diagnostics

- `slack_get_config` — Read non-secret settings for the selected `identityId`. Check the client, current binding, enabled state, listening scope and wakeup rules. Keep unrelated conversation IDs private.
- `slack_sidecar_status` — Check worker ownership, heartbeat age, recent errors and inbox delivery records for the same identity. Verify each step separately, from caching and matching through delivery and actual processing.

Use `slack_list_channels` to check membership, mute and watch state. Bots sync joined channels and their threads. DMs require a human account. Compare cached and refreshed history only within the requested scope.

Report the last verified step, missing evidence and the smallest corrective action. A queued event alone does not establish that a reply was produced. Never request a token in chat, transfer a binding, reauthorize, change settings or post a test message during a read-only diagnosis.
