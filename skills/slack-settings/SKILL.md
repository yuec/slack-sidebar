---
name: slack-settings
description: Inspect or change Slack Sidebar channel mute, watch or star, listening scope, polling interval, aliases and automatic wakeup rules. Use for 静音、关注频道、监听范围、唤醒设置.
---

# Slack Settings

Read `slack_get_config` for the selected identity and `slack_list_channels` for the requested channel. For inspection, report the current values and stop. Require an explicit change request and resolve ambiguous scope before writing.

- `slack_set_channel_mute` — Set `muted` for the requested identity and joined channel only. Muting suppresses automatic wakeups while retaining synchronization. Verify the resulting flag.
- `slack_set_watch_channel` — Set `watched` for the selected identity and channel on request. Watched channels remain eligible under `active_only`. Check mute separately and verify the new flag.
- `slack_update_config` — Read current settings and change only requested fields. The poll interval `pollIntervalSec` is global to this client, from 3 to 60 seconds. Scope `listenScope`, `aliases`, `enabled` and `wakeup` to the intended `identityId`. Read back the result.

Choose `all_joined` or `active_only` as requested. Keep existing mention, keyword, cooldown and automated-hop rules unless asked to change them. Direct-message wakeups require a human account. Never send test messages, rebind or edit credentials as part of a settings change.
