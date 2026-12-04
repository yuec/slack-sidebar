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

function formatWakeupClock(ts) {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec < 1e9) return '';
  return new Date(sec * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function decodeSlackEntities(str) {
  return String(str || '').replace(/&(amp|lt|gt);/g, (m, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    return m;
  });
}

function cleanSlackWakeupText(text) {
  const raw = String(text || '').trim();
  if (!raw) return '(empty message)';
  const cleaned = raw
    .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, (_, url, label) =>
      label.trim() === url.trim() ? url : `${label} (${url})`
    )
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<#[A-Z0-9_]+\|([^>]+)>/g, '#$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, (_, kind) => `@${kind.toLowerCase()}`);
  return decodeSlackEntities(cleaned);
}

function formatWakeupChannelLabel(channel, channelId) {
  if (channel?.kind === 'im') return '私信';
  if (channel?.kind === 'mpim') {
    const cleanGroup = String(channel.name || channelId || '')
      .replace(/^DM:\s*/i, '')
      .trim();
    return `群聊 ${cleanGroup || channelId}`;
  }
  const rawName = String(channel?.name || channelId || '').trim();
  if (/^DM:\s*/i.test(rawName)) return '私信';
  return rawName.startsWith('#') ? rawName : `#${rawName}`;
}

export function buildWakeupPrompt(msg, channel, rule) {
  const channelLabel = formatWakeupChannelLabel(channel, msg.channel_id);
  const sender = msg.user_name || msg.user_id || 'Unknown';
  const isThreadReply = Boolean(msg.thread_ts && String(msg.thread_ts) !== String(msg.ts));
  const clock = formatWakeupClock(msg.ts);

  const leftPart = isThreadReply
    ? `[Slack] ${channelLabel} (线程回复)`
    : `[Slack] ${channelLabel}`;
  const rightPart = clock ? `${sender} (${clock})` : sender;

  let keywordBadge = '';
  if (String(rule || '').startsWith('keyword:')) {
    const kw = String(rule).slice('keyword:'.length).trim();
    if (kw) keywordBadge = ` [关键词: ${kw}]`;
  }

  const header = `${leftPart} | ${rightPart}${keywordBadge}`;
  const body = cleanSlackWakeupText(msg.text);
  const refParts = [`channel=${msg.channel_id}`];
  if (isThreadReply) refParts.push(`thread=${msg.thread_ts}`);
  refParts.push(`ts=${msg.ts}`);

  return `${header}\n${body}\n\nref: ${refParts.join(' ')}`;
}
