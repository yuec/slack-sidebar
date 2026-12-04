function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAtHandle(text, handle) {
  const clean = String(handle || '').trim();
  if (!clean) return false;
  const escaped = escapeRegExp(clean);
  const re = new RegExp(
    `(?:^|[\\s(\\[{\\u3000-\\u303f\\uff00-\\uffef])@${escaped}(?=$|[\\s.,!?:;)\\]}\\u3000-\\u303f\\uff00-\\uffef，。！？：；、])`,
    'i'
  );
  return re.test(text);
}

export function evaluateWakeupMatch(
  cfg,
  msg,
  { channel = null, botUserId = '', selfIdentity = null } = {}
) {
  if (!cfg?.wakeup?.enabled) return { matched: false, reason: 'disabled' };
  if (!msg || !msg.channel_id || !msg.ts) return { matched: false, reason: 'invalid_message' };

  const senderId = String(msg.user_id || '');
  if (senderId === 'UDEMO_SELF' && !msg.allowSelfDemo) {
    return { matched: false, reason: 'self_message' };
  }
  if (botUserId && senderId === botUserId) {
    return { matched: false, reason: 'bot_self_message' };
  }
  if (selfIdentity?.userId && senderId === selfIdentity.userId && msg.source !== 'demo') {
    return { matched: false, reason: 'user_self_message' };
  }
  if (msg.source === 'sent') {
    return { matched: false, reason: 'outgoing_sent_message' };
  }

  if (cfg.wakeup.mode !== 'active-pane' && cfg.wakeup.watchedChannelsOnly && !channel?.watched) {
    return { matched: false, reason: 'not_watched_channel' };
  }

  const text = String(msg.text || '');
  const rawJson = String(msg.raw_json || '');
  const lower = text.toLowerCase();

  if (cfg.wakeup.triggerOnSelfMention !== false && selfIdentity) {
    const uid = String(selfIdentity.userId || '').trim();
    if (uid && (rawJson.includes(`<@${uid}>`) || text.includes(`<@${uid}>`))) {
      return { matched: true, rule: `self_mention:<@${uid}>` };
    }
    const handles = Array.from(
      new Set(
        [selfIdentity.name, selfIdentity.displayName, selfIdentity.realName]
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      )
    );
    for (const h of handles) {
      if (hasAtHandle(text, h)) {
        return { matched: true, rule: `self_mention:@${h}` };
      }
    }
  }

  if (cfg.wakeup.triggerOnDirectMessage !== false && channel?.kind === 'im') {
    return { matched: true, rule: 'direct_message' };
  }

  for (const kw of cfg.wakeup.triggerKeywords || []) {
    const clean = String(kw || '').trim();
    if (clean && lower.includes(clean.toLowerCase())) {
      return { matched: true, rule: `keyword:${clean}` };
    }
  }

  if (cfg.wakeup.triggerOnAllMessages) {
    return { matched: true, rule: 'all_messages' };
  }

  return { matched: false, reason: 'no_rule_matched' };
}

export function buildWakeupPrompt(msg, channel, rule) {
  const channelLabel = channel?.name || msg.channel_id;
  const sender = msg.user_name || msg.user_id || 'Unknown';
  const replyThreadTs = String(msg.thread_ts || msg.ts);
  const threadLine = msg.thread_ts
    ? `Thread: ${msg.thread_ts} (thread reply)`
    : `Thread: ${msg.ts} (top-level message)`;
  const readHint = msg.thread_ts
    ? `如需查看完整上下文，可调用 slack_read_messages(channelId="${msg.channel_id}", refresh=true) 和 slack_read_thread(channelId="${msg.channel_id}", threadTs="${replyThreadTs}", refresh=true)。`
    : `如需查看完整上下文，可调用 slack_read_messages(channelId="${msg.channel_id}", refresh=true)。`;
  return [
    `[Slack Event: ${rule}]`,
    `Channel: #${channelLabel} (${msg.channel_id})`,
    threadLine,
    `Sender: ${sender}`,
    `Timestamp: ${msg.ts}`,
    `Message:`,
    msg.text,
    ``,
    `右侧 Slack 侧边栏当前选中频道收到一条新消息。${readHint}是否回复以及如何回复由你自行决定（若需在对应消息下回复，可调用 slack_send_message 并指定 channelId="${msg.channel_id}" 与 threadTs="${replyThreadTs}"）。`,
  ].join('\n');
}
