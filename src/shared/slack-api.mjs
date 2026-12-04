import { injectDemoMessage, ensureDemoData } from './demo-seed.mjs';

const SLACK_API_BASE = 'https://slack.com/api';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pickReadToken(cfg) {
  if (cfg.userToken) return { token: cfg.userToken, kind: 'user' };
  if (cfg.botToken) return { token: cfg.botToken, kind: 'bot' };
  return { token: '', kind: 'none' };
}

export function pickWriteToken(cfg, sendAs = cfg.sendAs || 'auto') {
  if (sendAs === 'user') {
    return cfg.userToken ? { token: cfg.userToken, kind: 'user' } : { token: '', kind: 'none' };
  }
  if (sendAs === 'bot') {
    return cfg.botToken ? { token: cfg.botToken, kind: 'bot' } : { token: '', kind: 'none' };
  }
  if (cfg.userToken) return { token: cfg.userToken, kind: 'user' };
  if (cfg.botToken) return { token: cfg.botToken, kind: 'bot' };
  return { token: '', kind: 'none' };
}

export async function slackCall(
  method,
  token,
  params = {},
  { httpMethod = 'GET', retries = 2, timeoutMs = 10000 } = {}
) {
  if (!token) {
    throw new Error(`Missing Slack token for ${method}`);
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let url = `${SLACK_API_BASE}/${method}`;
    const headers = {
      Authorization: `Bearer ${token}`,
    };
    const init = {
      method: httpMethod,
      headers,
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    };

    if (httpMethod === 'GET') {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') {
          qs.set(k, String(v));
        }
      }
      const encoded = qs.toString();
      if (encoded) url += `?${encoded}`;
    } else {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(params);
    }

    const res = await fetch(url, init);
    if (res.status === 429 && attempt < retries) {
      const retryAfter = Number(res.headers.get('retry-after') || '2');
      await sleep(Math.max(1, Math.min(30, retryAfter)) * 1000);
      continue;
    }

    if (!res.ok) {
      const err = new Error(`Slack HTTP ${res.status} on ${method}`);
      err.status = res.status;
      if (res.status === 429) err.slackError = 'ratelimited';
      throw err;
    }

    const data = await res.json();
    if (!data.ok) {
      if (data.error === 'ratelimited' && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after') || '2');
        await sleep(Math.max(1, Math.min(30, retryAfter)) * 1000);
        continue;
      }
      const err = new Error(`Slack API error (${method}): ${data.error || 'unknown_error'}`);
      err.slackError = data.error;
      throw err;
    }
    return data;
  }

  throw new Error(`Slack rate limit exhausted on ${method}`);
}

export async function authTest(token) {
  if (!token) return null;
  return slackCall('auth.test', token, {}, { httpMethod: 'POST' });
}

function normalizeSlackUser(u) {
  const profile = u?.profile || {};
  return {
    id: String(u.id),
    name: u.name || String(u.id),
    display_name: profile.display_name || u.real_name || u.name || String(u.id),
    real_name: u.real_name || '',
    avatar: profile.image_48 || profile.image_32 || '',
    is_bot: Boolean(u.is_bot),
  };
}

function updateSelfIdentityIfMatched(db, record) {
  const currentSelf = db.getKv('self_identity', null);
  const hb = db.getKv('sidecar_heartbeat', null);
  const targetId = currentSelf?.userId || hb?.selfUserId || '';
  if (!targetId || targetId !== record.id) return false;
  const nextSelf = {
    userId: record.id,
    name: record.name || currentSelf?.name || '',
    displayName: record.display_name || record.name || '',
    realName: record.real_name || '',
  };
  if (
    !currentSelf ||
    currentSelf.name !== nextSelf.name ||
    currentSelf.displayName !== nextSelf.displayName ||
    currentSelf.realName !== nextSelf.realName
  ) {
    db.setKv('self_identity', nextSelf);
    return true;
  }
  return false;
}

export async function resolveUserInfo(db, token, userId, { forceRefresh = false, timeoutMs = 8000 } = {}) {
  if (!userId) return { id: '', name: 'Unknown', display_name: 'Unknown', real_name: '', is_bot: false };
  const cached = db.getUser(userId);
  if (!forceRefresh && cached && Date.now() - cached.updated_at < 15 * 60 * 1000) {
    return cached;
  }
  if (!token) {
    return cached || { id: userId, name: userId, display_name: userId, real_name: '', is_bot: false };
  }
  try {
    const res = await slackCall('users.info', token, { user: userId }, { retries: 0, timeoutMs });
    const record = normalizeSlackUser({ ...(res.user || {}), id: userId });
    db.upsertUsers([record]);
    if (cached && (cached.display_name !== record.display_name || cached.name !== record.name)) {
      db.propagateUserUpdates([
        {
          id: userId,
          oldName: cached.name,
          oldDisplayName: cached.display_name,
          newName: record.name,
          newDisplayName: record.display_name,
        },
      ]);
    }
    updateSelfIdentityIfMatched(db, record);
    return record;
  } catch {
    return cached || { id: userId, name: userId, display_name: userId, real_name: '', is_bot: false };
  }
}

export async function syncWorkspaceUsers(db, cfg, { maxPages = 5 } = {}) {
  if (cfg.demoMode) {
    return { count: 0, changed: [] };
  }
  const { token } = pickReadToken(cfg);
  if (!token) {
    return { count: 0, changed: [] };
  }

  let cursor = '';
  const records = [];
  const changed = [];

  for (let page = 0; page < maxPages; page += 1) {
    const res = await slackCall('users.list', token, {
      limit: 200,
      cursor: cursor || undefined,
    });
    for (const u of res.members || []) {
      if (!u || !u.id || u.deleted) continue;
      const record = normalizeSlackUser(u);
      records.push(record);
      const prev = db.getUser(record.id);
      if (prev && (prev.display_name !== record.display_name || prev.name !== record.name)) {
        changed.push({
          id: record.id,
          oldName: prev.name,
          oldDisplayName: prev.display_name,
          newName: record.name,
          newDisplayName: record.display_name,
        });
      }
      updateSelfIdentityIfMatched(db, record);
    }
    cursor = res.response_metadata?.next_cursor || '';
    if (!cursor) break;
  }

  if (records.length > 0) {
    db.upsertUsers(records);
  }
  if (changed.length > 0) {
    db.propagateUserUpdates(changed);
  }

  return { count: records.length, changed };
}

export function handleSocketUserChangeEvent(db, userObj) {
  if (!userObj || !userObj.id) return null;
  const record = normalizeSlackUser(userObj);
  const prev = db.getUser(record.id);
  db.upsertUsers([record]);
  const renamed = Boolean(prev && (prev.display_name !== record.display_name || prev.name !== record.name));
  if (renamed) {
    db.propagateUserUpdates([
      {
        id: record.id,
        oldName: prev.name,
        oldDisplayName: prev.display_name,
        newName: record.name,
        newDisplayName: record.display_name,
      },
    ]);
  }
  const selfUpdated = updateSelfIdentityIfMatched(db, record);
  return { record, renamed, selfUpdated };
}

export async function syncChannels(db, cfg, { maxPages = 3 } = {}) {
  if (cfg.demoMode) {
    ensureDemoData(db);
    return db.listChannels();
  }

  const { token } = pickReadToken(cfg);
  if (!token) return db.listChannels();

  const types = 'public_channel,private_channel,mpim,im';
  let cursor = '';
  const all = [];

  for (let page = 0; page < maxPages; page += 1) {
    const res = await slackCall('conversations.list', token, {
      types,
      exclude_archived: true,
      limit: 100,
      cursor: cursor || undefined,
    });

    for (const ch of res.channels || []) {
      let kind = 'public_channel';
      let name = ch.name || ch.id;
      if (ch.is_im) {
        kind = 'im';
        const partner = await resolveUserInfo(db, token, ch.user);
        name = `DM: ${partner.display_name || partner.name || ch.user || ch.id}`;
      } else if (ch.is_mpim) {
        kind = 'mpim';
        name = ch.purpose?.value || ch.name || ch.id;
      } else if (ch.is_private) {
        kind = 'private_channel';
      }

      all.push({
        id: ch.id,
        name,
        kind,
        topic: ch.topic?.value || ch.purpose?.value || '',
        is_member: ch.is_im ? true : ch.is_member !== false,
        unread_count: 0,
        last_ts: '0',
      });
    }

    cursor = res.response_metadata?.next_cursor || '';
    if (!cursor) break;
  }

  if (all.length > 0) {
    db.upsertChannels(all);
  }
  return db.listChannels();
}

function formatMessageText(rawMsg, resolvedNamesMap) {
  let text = typeof rawMsg.text === 'string' ? rawMsg.text : '';
  if (!text && Array.isArray(rawMsg.attachments) && rawMsg.attachments.length > 0) {
    text = rawMsg.attachments.map((a) => a.fallback || a.text || a.title || '').filter(Boolean).join('\n');
  }
  if (!text && Array.isArray(rawMsg.files) && rawMsg.files.length > 0) {
    text = rawMsg.files.map((f) => `[File: ${f.name || f.title || 'attachment'}]`).join(' ');
  }
  if (resolvedNamesMap && text) {
    text = text.replace(/<@([A-Z0-9_]+)>/g, (full, uid) => {
      const name = resolvedNamesMap.get(uid);
      return name ? `@${name}` : full;
    });
  }
  return text || '(empty message)';
}

async function normalizeSlackMessages(db, token, channelId, rawMessages, source) {
  const userIds = new Set();
  for (const m of rawMessages) {
    if (m.user) userIds.add(m.user);
    const mentions = String(m.text || '').matchAll(/<@([A-Z0-9_]+)>/g);
    for (const match of mentions) {
      userIds.add(match[1]);
    }
  }

  const namesMap = new Map();
  await Promise.all(
    Array.from(userIds).map(async (uid) => {
      const info = await resolveUserInfo(db, token, uid);
      namesMap.set(uid, info.display_name || info.name || uid);
    })
  );

  return rawMessages
    .filter((m) => m && m.ts && m.subtype !== 'channel_join' && m.subtype !== 'channel_leave')
    .map((m) => {
      const uid = m.user || m.bot_id || 'bot';
      const userName =
        (m.user && namesMap.get(m.user)) ||
        m.username ||
        m.bot_profile?.name ||
        uid;
      return {
        channel_id: channelId,
        ts: String(m.ts),
        thread_ts: m.thread_ts ? String(m.thread_ts) : null,
        user_id: uid,
        user_name: userName,
        text: formatMessageText(m, namesMap),
        reply_count: Number(m.reply_count || 0),
        reactions: Array.isArray(m.reactions)
          ? m.reactions.map((r) => ({ name: r.name, count: r.count }))
          : [],
        source,
        raw_json: JSON.stringify(m),
      };
    });
}

export async function syncChannelHistory(
  db,
  cfg,
  channelId,
  {
    limit = 40,
    oldest = null,
    incrementUnread = false,
    syncUpdatedThreads = false,
    maxThreadsToSync = 3,
    retries = 2,
    timeoutMs = 10000,
  } = {}
) {
  if (cfg.demoMode) {
    ensureDemoData(db);
    return { fetched: 0, inserted: 0, newlyInserted: [], messages: db.listMessages(channelId, { limit }) };
  }

  const { token } = pickReadToken(cfg);
  if (!token || !channelId) {
    return { fetched: 0, inserted: 0, newlyInserted: [], messages: db.listMessages(channelId, { limit }) };
  }

  const res = await slackCall(
    'conversations.history',
    token,
    {
      channel: channelId,
      limit: Math.max(1, Math.min(100, limit)),
      oldest: oldest || undefined,
    },
    { retries, timeoutMs }
  );

  const rawMsgs = res.messages || [];
  const normalized = await normalizeSlackMessages(db, token, channelId, rawMsgs, 'poll');
  const { inserted: topInserted, messages: topNewlyInserted } = db.upsertMessages(normalized, {
    incrementUnreadForInactive: incrementUnread,
  });

  let totalInserted = topInserted;
  const allNewlyInserted = [...topNewlyInserted];

  if (syncUpdatedThreads) {
    const updatedThreads = rawMsgs.filter((m) => m && m.ts && Number(m.reply_count || 0) > 0 && m.latest_reply);
    let syncedThreads = 0;
    for (const parent of updatedThreads) {
      if (syncedThreads >= maxThreadsToSync) break;
      const parentTs = String(parent.ts);
      const cachedLatest = db.getThreadLatestTs(channelId, parentTs);
      if (String(parent.latest_reply) > cachedLatest) {
        syncedThreads += 1;
        try {
          const repRes = await slackCall(
            'conversations.replies',
            token,
            {
              channel: channelId,
              ts: parentTs,
              limit: 100,
            },
            { retries: 0, timeoutMs: 8000 }
          );
          const repNorm = await normalizeSlackMessages(db, token, channelId, repRes.messages || [], 'thread_poll');
          const { inserted: repInserted, messages: repNew } = db.upsertMessages(repNorm, {
            incrementUnreadForInactive: false,
          });
          totalInserted += repInserted;
          allNewlyInserted.push(...repNew);
        } catch {
          // ignore transient thread reply poll error
        }
      }
    }
  }

  return {
    fetched: normalized.length,
    inserted: totalInserted,
    newlyInserted: allNewlyInserted,
    messages: db.listMessages(channelId, { limit }),
  };
}

export async function syncThreadReplies(
  db,
  cfg,
  channelId,
  threadTs,
  { limit = 100, retries = 0, timeoutMs = 8000 } = {}
) {
  if (cfg.demoMode) {
    ensureDemoData(db);
    return db.listThreadMessages(channelId, threadTs, { limit });
  }

  const { token } = pickReadToken(cfg);
  if (!token || !channelId || !threadTs) {
    return db.listThreadMessages(channelId, threadTs, { limit });
  }

  const res = await slackCall(
    'conversations.replies',
    token,
    {
      channel: channelId,
      ts: threadTs,
      limit: Math.max(1, Math.min(100, limit)),
    },
    { retries, timeoutMs }
  );

  const normalized = await normalizeSlackMessages(db, token, channelId, res.messages || [], 'thread_poll');
  db.upsertMessages(normalized, { incrementUnreadForInactive: false });
  return db.listThreadMessages(channelId, threadTs, { limit });
}

export function formatOutgoingMentions(text, users = []) {
  const src = String(text || '');
  const byLowerKey = new Map([
    ['here', { key: 'here', slack: '<!here>', display: '@here', isBot: false }],
    ['channel', { key: 'channel', slack: '<!channel>', display: '@channel', isBot: false }],
    ['everyone', { key: 'everyone', slack: '<!everyone>', display: '@everyone', isBot: false }],
  ]);
  const idToDisplay = new Map();

  for (const u of users || []) {
    if (!u || !u.id || u.id === 'USLACKBOT') continue;
    const uid = String(u.id).trim();
    const label = String(u.display_name || u.name || uid).trim();
    if (!uid || !label) continue;
    idToDisplay.set(uid, label);

    for (const candidateRaw of [u.display_name, u.name]) {
      const candidate = String(candidateRaw || '').trim();
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      const existing = byLowerKey.get(lower);
      if (!existing || (!u.is_bot && existing.isBot)) {
        byLowerKey.set(lower, {
          key: candidate,
          slack: `<@${uid}>`,
          display: `@${label}`,
          isBot: Boolean(u.is_bot),
        });
      }
    }
  }

  const candidates = Array.from(byLowerKey.values()).sort((a, b) => b.key.length - a.key.length);
  const codeSegments = src.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  let slackOut = '';
  let displayOut = '';
  let resolvedCount = 0;

  for (const seg of codeSegments) {
    if (!seg) continue;
    if (
      (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) ||
      (seg.startsWith('`') && seg.endsWith('`') && seg.length >= 2)
    ) {
      slackOut += seg;
      displayOut += seg;
      continue;
    }

    const tokenParts = seg.split(/(<@[A-Z0-9_]+>|<!(?:here|channel|everyone)(?:\|[^>]+)?>)/g);
    for (const part of tokenParts) {
      if (!part) continue;
      const userTok = part.match(/^<@([A-Z0-9_]+)>$/);
      if (userTok) {
        slackOut += part;
        displayOut += `@${idToDisplay.get(userTok[1]) || userTok[1]}`;
        continue;
      }
      const bcTok = part.match(/^<!(here|channel|everyone)(?:\|[^>]+)?>$/);
      if (bcTok) {
        slackOut += part;
        displayOut += `@${bcTok[1]}`;
        continue;
      }

      const partLower = part.toLowerCase();
      let idx = 0;
      while (idx < part.length) {
        const at = part.indexOf('@', idx);
        if (at === -1) {
          const tail = part.slice(idx);
          slackOut += tail;
          displayOut += tail;
          break;
        }
        if (at > idx) {
          const head = part.slice(idx, at);
          slackOut += head;
          displayOut += head;
        }
        const prevCh = at > 0 ? part[at - 1] : '';
        if (prevCh && /[A-Za-z0-9._+-]/.test(prevCh)) {
          slackOut += '@';
          displayOut += '@';
          idx = at + 1;
          continue;
        }

        let matched = null;
        for (const c of candidates) {
          const kLower = c.key.toLowerCase();
          if (!partLower.startsWith(kLower, at + 1)) continue;
          const endPos = at + 1 + c.key.length;
          const nextCh = endPos < part.length ? part[endPos] : '';
          if (!nextCh || !/[A-Za-z0-9._-]/.test(nextCh)) {
            matched = { entry: c, endPos };
            break;
          }
        }
        if (matched) {
          slackOut += matched.entry.slack;
          displayOut += matched.entry.display;
          resolvedCount += 1;
          idx = matched.endPos;
        } else {
          slackOut += '@';
          displayOut += '@';
          idx = at + 1;
        }
      }
    }
  }

  return { slackText: slackOut, displayText: displayOut, resolvedCount };
}

export async function postMessage(db, cfg, { channelId, text, threadTs = null, sendAs = cfg.sendAs } = {}) {
  const cleanText = String(text || '').trim();
  if (!channelId) throw new Error('channelId is required');
  if (!cleanText) throw new Error('Message text cannot be empty');

  let users = db.listUsers({ includeBots: true });
  if (!cfg.demoMode && users.length === 0 && /@[^\s]/.test(cleanText)) {
    await syncWorkspaceUsers(db, cfg).catch(() => {});
    users = db.listUsers({ includeBots: true });
  }
  const { slackText, displayText } = formatOutgoingMentions(cleanText, users);

  if (cfg.demoMode || String(channelId).startsWith('DEMO_')) {
    ensureDemoData(db);
    return injectDemoMessage(db, {
      channelId,
      text: displayText,
      senderName: 'You (Demo)',
      senderId: 'UDEMO_SELF',
      threadTs,
      markUnread: false,
      source: 'sent',
    });
  }

  const { token, kind } = pickWriteToken(cfg, sendAs);
  if (!token) {
    throw new Error(`No Slack token available for sendAs="${sendAs}"`);
  }

  const payload = {
    channel: channelId,
    text: slackText,
  };
  if (threadTs) {
    payload.thread_ts = threadTs;
  }

  const res = await slackCall('chat.postMessage', token, payload, { httpMethod: 'POST' });
  const ts = String(res.ts || (Date.now() / 1000).toFixed(6));
  const msgObj = res.message || {};
  const userId = msgObj.user || (kind === 'user' ? 'self' : 'bot');
  const userInfo = await resolveUserInfo(db, token, msgObj.user);

  const record = {
    channel_id: channelId,
    ts,
    thread_ts: threadTs || null,
    user_id: userId,
    user_name: userInfo?.display_name || msgObj.username || (kind === 'user' ? 'You' : 'Antigravity Bot'),
    text: displayText,
    reply_count: 0,
    reactions: [],
    source: 'sent',
    raw_json: JSON.stringify(res),
  };
  db.upsertMessages([record], { incrementUnreadForInactive: false });
  if (threadTs) {
    db.bumpParentReplyCount(channelId, threadTs);
  }
  return record;
}

export function formatQuotedText(quoteMsg, replyText) {
  const author = quoteMsg?.user_name || quoteMsg?.user_id || 'Unknown';
  const rawLines = String(quoteMsg?.text || '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  let joined = rawLines.slice(0, 3).join('\n');
  if (joined.length > 240) {
    joined = `${joined.slice(0, 237)}...`;
  } else if (rawLines.length > 3) {
    joined = `${joined}\n...`;
  }
  if (!joined) joined = '(empty message)';
  const quotedLines = joined.split('\n').map((l) => `> ${l}`);
  const body = String(replyText || '').trim();
  return body
    ? `> *${author}*：\n${quotedLines.join('\n')}\n\n${body}`
    : `> *${author}*：\n${quotedLines.join('\n')}`;
}

export async function deleteMessage(db, cfg, { channelId, ts, sendAs = cfg.sendAs } = {}) {
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(ts || '').trim();
  if (!cleanChannel) throw new Error('channelId is required');
  if (!cleanTs) throw new Error('ts is required');

  if (cfg.demoMode || cleanChannel.startsWith('DEMO_')) {
    ensureDemoData(db);
    const res = db.deleteMessage(cleanChannel, cleanTs);
    return { ok: true, channelId: cleanChannel, ts: cleanTs, ...res };
  }

  const { token } = pickWriteToken(cfg, sendAs);
  if (!token) {
    throw new Error(`No Slack token available for sendAs="${sendAs}"`);
  }

  try {
    await slackCall(
      'chat.delete',
      token,
      { channel: cleanChannel, ts: cleanTs },
      { httpMethod: 'POST', retries: 0, timeoutMs: 8000 }
    );
  } catch (err) {
    if (err?.slackError === 'cant_delete_message') {
      throw new Error('无法撤回该消息：Slack 仅允许撤回本人发送的消息');
    }
    if (err?.slackError !== 'message_not_found') {
      throw err;
    }
  }

  const res = db.deleteMessage(cleanChannel, cleanTs);
  return { ok: true, channelId: cleanChannel, ts: cleanTs, ...res };
}

export async function searchSlackApiMessages(db, cfg, query, { count = 20 } = {}) {
  if (cfg.demoMode || !cfg.userToken) {
    return { usedSlackApi: false, results: db.searchMessages(query, { limit: count }) };
  }
  const res = await slackCall('search.messages', cfg.userToken, {
    query,
    count: Math.max(1, Math.min(50, count)),
    sort: 'timestamp',
    sort_dir: 'desc',
  });
  const matches = res.messages?.matches || [];
  const results = matches.map((m) => ({
    channel_id: m.channel?.id || '',
    channel_name: m.channel?.name || m.channel?.id || '',
    ts: String(m.ts || ''),
    thread_ts: m.thread_ts || null,
    user_id: m.user || '',
    user_name: m.username || m.user || 'Unknown',
    text: m.text || '',
    permalink: m.permalink || '',
    source: 'slack_search',
  }));
  return { usedSlackApi: true, results };
}

export async function openSocketConnection(appToken) {
  const res = await slackCall('apps.connections.open', appToken, {}, { httpMethod: 'POST' });
  if (!res.url) {
    throw new Error('Slack apps.connections.open did not return a WebSocket URL');
  }
  return res.url;
}

export async function handleSocketMessageEvent(db, cfg, event, { botUserId = '', selfUserId = '' } = {}) {
  if (!event || !event.channel || !event.ts) return null;
  if (event.subtype === 'message_deleted') {
    const deletedTs = String(event.deleted_ts || event.previous_message?.ts || '').trim();
    if (deletedTs) {
      db.deleteMessage(String(event.channel), deletedTs);
    }
    return null;
  }
  if (
    ['message_changed', 'message_replied', 'channel_join', 'channel_leave'].includes(
      event.subtype
    )
  ) {
    return null;
  }

  const { token } = pickReadToken(cfg);
  const uid = event.user || event.bot_id || 'bot';
  const userInfo = event.user ? await resolveUserInfo(db, token, event.user) : null;
  const userName = userInfo?.display_name || event.username || event.bot_profile?.name || uid;

  const namesMap = new Map();
  if (event.user && userName) namesMap.set(event.user, userName);
  const mentions = String(event.text || '').matchAll(/<@([A-Z0-9_]+)>/g);
  for (const match of mentions) {
    const mInfo = await resolveUserInfo(db, token, match[1]);
    namesMap.set(match[1], mInfo.display_name || mInfo.name || match[1]);
  }

  const isFromOwnBot = Boolean(botUserId && uid === botUserId) || Boolean(event.bot_id);
  const isFromSelf = Boolean(selfUserId && uid === selfUserId);

  const msg = {
    channel_id: String(event.channel),
    ts: String(event.ts),
    thread_ts: event.thread_ts ? String(event.thread_ts) : null,
    user_id: uid,
    user_name: userName,
    text: formatMessageText(event, namesMap),
    reply_count: 0,
    reactions: [],
    source: isFromSelf ? 'sent' : 'socket',
    raw_json: JSON.stringify(event),
  };

  const wasKnownChannel = Boolean(db.getChannel(msg.channel_id));
  if (!wasKnownChannel) {
    db.upsertChannels([
      {
        id: msg.channel_id,
        name: msg.channel_id,
        kind: msg.channel_id.startsWith('D') ? 'im' : msg.channel_id.startsWith('G') ? 'private_channel' : 'public_channel',
        last_ts: msg.ts,
      },
    ]);
  }

  const { inserted } = db.upsertMessages([msg], {
    incrementUnreadForInactive: !isFromOwnBot && !isFromSelf,
  });

  if (inserted > 0 && msg.thread_ts && msg.thread_ts !== msg.ts) {
    db.bumpParentReplyCount(msg.channel_id, msg.thread_ts);
  }

  return {
    msg,
    inserted: inserted > 0,
    isFromOwnBot,
    isFromSelf,
    isNewChannel: !wasKnownChannel,
  };
}
