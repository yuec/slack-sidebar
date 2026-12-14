import { getHostAdapter } from '../hosts/index.mjs';
import { supportsConversation } from './conversations.mjs';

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

function parseRawJsonSafe(rawJsonStr) {
  if (!rawJsonStr) return null;
  try {
    return JSON.parse(rawJsonStr);
  } catch {
    return null;
  }
}

export function isMessageFromIdentity(identity, msg) {
  if (!identity || !msg) return false;
  const senderId = String(msg.user_id || '').trim();
  if (identity.userId && senderId && senderId === identity.userId) {
    return true;
  }
  if (identity.botId) {
    const raw = parseRawJsonSafe(msg.raw_json);
    const rawBotId = raw?.bot_id ? String(raw.bot_id).trim() : '';
    if (rawBotId && rawBotId === identity.botId) {
      return true;
    }
  }
  return false;
}

export function isAutomatedMessage(
  msg,
  { automatedUserIds = new Set(), automatedBotIds = new Set() } = {}
) {
  if (!msg) return false;
  if (msg.source === 'ui_sent') return false;
  if (msg.source === 'agent_sent' || msg.source === 'bot_sent') return true;
  const senderId = String(msg.user_id || '').trim();
  if (senderId && automatedUserIds.has(senderId)) return true;
  const raw = parseRawJsonSafe(msg.raw_json);
  const rawBotId = raw?.bot_id ? String(raw.bot_id).trim() : '';
  if (rawBotId) return true;
  if (raw?.subtype === 'bot_message') return true;
  if (rawBotId && automatedBotIds.has(rawBotId)) return true;
  return false;
}

export function evaluateIdentityWakeupMatch(
  identity,
  msg,
  {
    channel = null,
    membership = null,
    activeChannelId = null,
    trailingAutomatedCount = 0,
    automatedUserIds = new Set(),
    automatedBotIds = new Set(),
  } = {}
) {
  if (!identity?.enabled || !identity?.wakeup?.enabled) {
    return { matched: false, reason: 'disabled' };
  }
  if (!msg || !msg.channel_id || !msg.ts) {
    return { matched: false, reason: 'invalid_message' };
  }
  if (!supportsConversation(identity, channel?.kind ?? membership?.kind)) {
    return { matched: false, reason: 'unsupported_conversation' };
  }
  if (membership?.muted) {
    return { matched: false, reason: 'channel_muted' };
  }
  if (isMessageFromIdentity(identity, msg)) {
    return { matched: false, reason: 'self_identity_message' };
  }
  if (
    identity.listenScope === 'active_only' &&
    !membership?.watched &&
    activeChannelId !== msg.channel_id
  ) {
    return { matched: false, reason: 'outside_listen_scope' };
  }

  const text = String(msg.text || '');
  const rawJson = String(msg.raw_json || '');
  const lower = text.toLowerCase();
  const wakeCfg = identity.wakeup || {};

  let matchedRule = '';
  if (wakeCfg.triggerOnMention !== false) {
    const uid = String(identity.userId || '').trim();
    if (uid && (rawJson.includes(`<@${uid}>`) || text.includes(`<@${uid}>`))) {
      matchedRule = `mention:<@${uid}>`;
    }
    if (!matchedRule) {
      const handles = Array.from(
        new Set(
          [
            identity.name,
            identity.handle,
            identity.id,
            ...(Array.isArray(identity.aliases) ? identity.aliases : []),
          ]
            .map((s) => String(s || '').trim())
            .filter(Boolean)
        )
      );
      for (const h of handles) {
        if (hasAtHandle(text, h)) {
          matchedRule = `mention:@${h}`;
          break;
        }
      }
    }
  }

  if (!matchedRule && wakeCfg.triggerOnDirectMessage !== false && channel?.kind === 'im') {
    matchedRule = 'direct_message';
  }

  if (!matchedRule) {
    for (const kw of wakeCfg.triggerKeywords || []) {
      const clean = String(kw || '').trim();
      if (clean && lower.includes(clean.toLowerCase())) {
        matchedRule = `keyword:${clean}`;
        break;
      }
    }
  }

  if (!matchedRule && wakeCfg.triggerOnAllMessages) {
    matchedRule = 'all_messages';
  }

  if (!matchedRule) {
    return { matched: false, reason: 'no_rule_matched' };
  }

  const isAuto = isAutomatedMessage(msg, { automatedUserIds, automatedBotIds });
  const maxHops = Number(wakeCfg.maxAutomatedHops ?? 10);
  const hopCount = Number(trailingAutomatedCount || 0);
  if (maxHops > 0 && isAuto && hopCount > maxHops) {
    return {
      matched: false,
      blocked: true,
      reason: 'hop_limit_exceeded',
      rule: matchedRule,
      hop: hopCount,
      maxHops,
    };
  }

  return {
    matched: true,
    rule: matchedRule,
    isAutomated: isAuto,
    hop: isAuto ? hopCount : 0,
    maxHops,
  };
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

export function buildIdentityWakeupPrompt(
  identity,
  msg,
  channel,
  rule,
  { hop = 0, maxHops = 0 } = {}
) {
  const identityName = identity?.name || identity?.handle || identity?.id || 'Agent';
  const channelLabel = formatWakeupChannelLabel(channel, msg.channel_id);
  const sender = msg.user_name || msg.user_id || 'Unknown';
  const isThreadReply = Boolean(msg.thread_ts && String(msg.thread_ts) !== String(msg.ts));
  const clock = formatWakeupClock(msg.ts);

  const leftPart = isThreadReply
    ? `[Slack -> @${identityName}] ${channelLabel} (线程回复)`
    : `[Slack -> @${identityName}] ${channelLabel}`;
  const rightPart = clock ? `${sender} (${clock})` : sender;

  let keywordBadge = '';
  if (String(rule || '').startsWith('keyword:')) {
    const kw = String(rule).slice('keyword:'.length).trim();
    if (kw) keywordBadge = ` [关键词: ${kw}]`;
  }

  const header = `${leftPart} | ${rightPart}${keywordBadge}`;
  const body = cleanSlackWakeupText(msg.text);
  const refParts = [`identity=${identity.id}`, `channel=${msg.channel_id}`];
  if (isThreadReply) refParts.push(`thread=${msg.thread_ts}`);
  refParts.push(`ts=${msg.ts}`);
  if (hop > 0 && maxHops > 0) {
    refParts.push(`hop=${hop}/${maxHops}`);
  }

  return `${header}\n${body}\n\nref: ${refParts.join(' ')}`;
}

export function buildIdentityHandshakePrompt(identity) {
  const name = identity?.name || identity?.handle || identity?.id || 'Slack Agent';
  const team = identity?.teamName || identity?.teamId || 'unknown';
  const adapter = getHostAdapter(identity?.target?.adapter);
  const adapterId = adapter?.id || 'antigravity';
  if (adapterId === 'antigravity') {
    return [
      `[Slack Identity Bound] 本对话右侧 Slack 侧边栏已绑定身份：@${name} (identityId=${identity.id}, kind=${identity.kind}, workspace=${team})。`,
      `请记住在后续调用 Slack 工具（如 slack_list_channels / slack_read_messages / slack_send_message）时传入 identityId="${identity.id}"。`,
      `请立即检查当前运行环境中的 ANTIGRAVITY_CONVERSATION_ID（若在 shell 环境变量中可用），并调用一次 slack_bind_conversation(identityId="${identity.id}", conversationId="<值>") 登记本会话 ID，以便切走标签页后仍可通过后台唤醒收到消息。`,
      '注意：这是本地握手登记，不要向 Slack 频道发送任何消息。',
    ].join('\n');
  }
  const envHint =
    (Array.isArray(adapter?.sessionEnvVars) && adapter.sessionEnvVars.length > 0
      ? adapter.sessionEnvVars.join(' / ')
      : '当前会话 ID');
  return [
    `[Slack Identity Bound] 本对话已绑定 Slack 身份：@${name} (identityId=${identity.id}, kind=${identity.kind}, workspace=${team}, adapter=${adapterId})。`,
    `请记住在后续调用 Slack 工具（如 slack_list_channels / slack_read_messages / slack_send_message）时传入 identityId="${identity.id}"。`,
    `若当前环境可读取会话 ID（${envHint}），可调用一次 slack_bind_conversation(identityId="${identity.id}", conversationId="<值>", adapter="${adapterId}") 登记后台唤醒目标；在 ${adapter?.label || adapterId} 无头模式下 Sidecar 也会自动记录并复用返回的会话 ID。`,
    '注意：这是本地握手登记，不要向 Slack 频道发送任何消息。',
  ].join('\n');
}
