import { ensureFreshIdentityToken } from './oauth.mjs';
import { conversationTypes, getJoinedChannel, listJoinedChannels, supportsConversation } from './conversations.mjs';
import { pickThumbnail } from './slack-files.mjs';

const SLACK_API_BASE = 'https://slack.com/api';
const TERMINAL_AUTH_ERRORS = new Set([
  'invalid_grant',
  'invalid_auth',
  'token_revoked',
  'account_inactive',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function slackCall(
  method,
  token,
  params = {},
  { httpMethod = 'GET', form = false, retries = 2, timeoutMs = 10000, onHeaders = null } = {}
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
    } else if (form) {
      // A few methods read no JSON body.
      init.body = new URLSearchParams(params);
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
      // Some answers carry their meaning in a flag, not in error: conversations.leave
      // says { ok: false, not_in_channel: true }.
      err.slackData = data;
      throw err;
    }
    onHeaders?.(res.headers);
    return data;
  }

  throw new Error(`Slack rate limit exhausted on ${method}`);
}

async function runWithIdentityToken(db, identity, fn) {
  let active = identity;
  if (!active || !active.accessToken) {
    throw new Error('请先为该身份配置 Slack 授权凭证');
  }
  if (db && active.refreshToken && active.id) {
    try {
      const refreshed = await ensureFreshIdentityToken(db, active.id);
      if (refreshed?.accessToken) {
        active = refreshed;
      }
    } catch (err) {
      if (TERMINAL_AUTH_ERRORS.has(err?.slackError || '')) {
        throw new Error(`身份「${active.name}」的 Slack 登录凭证已失效，请重新授权。`);
      }
    }
  }

  try {
    return await fn(active.accessToken, active);
  } catch (err) {
    const code = err?.slackError || '';
    if (code === 'token_expired' && db && active.refreshToken && active.id) {
      const refreshed = await ensureFreshIdentityToken(db, active.id, { force: true });
      if (!refreshed?.accessToken) {
        throw new Error(`身份「${active.name}」的 Slack 登录凭证已失效，请重新授权。`);
      }
      return await fn(refreshed.accessToken, refreshed);
    }
    if (TERMINAL_AUTH_ERRORS.has(code) && db && active.id && typeof db.setKv === 'function') {
      db.setKv(`identity_auth_notice:${active.id}`, {
        code,
        message: `身份「${active.name}」的 Slack 凭证已失效 (${code})，请重新授权。`,
        updatedAt: Date.now(),
      });
    }
    throw err;
  }
}

export async function verifyIdentityToken(accessToken) {
  const token = String(accessToken || '').trim();
  if (!token) {
    throw new Error('Slack Token 不能为空');
  }
  // Every Slack answer names the scopes its token holds in this header.
  let scopes = null;
  const res = await slackCall('auth.test', token, {}, {
    httpMethod: 'POST',
    onHeaders: (headers) => {
      const granted = headers.get('x-oauth-scopes');
      if (granted) scopes = granted.split(',').map((s) => s.trim()).filter(Boolean);
    },
  });
  if (!res || !res.user_id) {
    throw new Error('Slack auth.test 未返回有效的 user_id');
  }
  return {
    userId: String(res.user_id || '').trim(),
    botId: String(res.bot_id || '').trim(),
    userName: String(res.user || '').trim(),
    teamId: String(res.team_id || '').trim(),
    teamName: String(res.team || '').trim(),
    // null when Slack did not say.
    scopes,
  };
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

export function buildKnownMentionUsers(db, cfg) {
  const cached = db ? db.listUsers({ includeBots: true }) : [];
  const byId = new Map();
  for (const u of cached) {
    if (!u || !u.id) continue;
    byId.set(u.id, { ...u });
  }
  for (const ident of cfg?.identities || []) {
    if (!ident || !ident.userId) continue;
    const prev = byId.get(ident.userId);
    const aliases = Array.from(
      new Set([ident.id, ...(Array.isArray(ident.aliases) ? ident.aliases : [])].filter(Boolean))
    );
    byId.set(ident.userId, {
      id: ident.userId,
      name: ident.handle || prev?.name || ident.name || ident.id,
      display_name: ident.name || prev?.display_name || ident.handle || ident.userId,
      avatar: prev?.avatar || '',
      is_bot: ident.kind === 'bot' ? true : Boolean(prev?.is_bot),
      aliases,
    });
  }
  return Array.from(byId.values());
}

function buildMentionDisplayMap(db, cfg) {
  const map = db ? db.getUserDisplayMap() : new Map();
  for (const ident of cfg?.identities || []) {
    if (!ident || !ident.userId) continue;
    if (!map.has(ident.userId) || ident.name) {
      map.set(ident.userId, ident.name || ident.handle || ident.userId);
    }
  }
  return map;
}

async function resolveUserInfo(db, token, userId, { forceRefresh = false, timeoutMs = 8000 } = {}) {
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
    return record;
  } catch {
    return cached || { id: userId, name: userId, display_name: userId, real_name: '', is_bot: false };
  }
}

async function syncWorkspaceUsersWithToken(db, token, { maxPages = 5 } = {}) {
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

export async function syncIdentityWorkspaceUsers(db, identity, { maxPages = 5 } = {}) {
  if (!identity || !identity.accessToken) {
    return { count: 0, changed: [] };
  }
  return runWithIdentityToken(db, identity, (token) =>
    syncWorkspaceUsersWithToken(db, token, { maxPages })
  );
}

export async function syncIdentityChannels(
  db,
  identity,
  { maxPages = 3, removeDeparted = true } = {}
) {
  if (!identity) {
    return { newlyJoined: [], removed: [], total: 0, channels: [] };
  }
  if (!identity.accessToken) {
    return { newlyJoined: [], removed: [], total: 0, channels: listJoinedChannels(db, identity) };
  }

  return runWithIdentityToken(db, identity, async (token, activeIdentity) => {
    const types = conversationTypes(activeIdentity).join(',');
    let cursor = '';
    const all = [];
    const baselineTsByChannel = new Map();

    for (let page = 0; page < maxPages; page += 1) {
      const res = await slackCall('users.conversations', token, {
        types,
        exclude_archived: true,
        limit: 100,
        cursor: cursor || undefined,
      });

      for (const ch of res.channels || []) {
        const kind = ch.is_im ? 'im' : ch.is_mpim ? 'mpim'
          : ch.is_private ? 'private_channel' : 'public_channel';
        if (!supportsConversation(activeIdentity, kind)) continue;
        let name = ch.name || ch.id;
        if (kind === 'im') {
          const partner = await resolveUserInfo(db, token, ch.user);
          name = `DM: ${partner.display_name || partner.name || ch.user || ch.id}`;
        } else if (kind === 'mpim') {
          name = ch.purpose?.value || ch.name || ch.id;
        }

        const existingMembership = db.getIdentityChannel(activeIdentity.id, ch.id);
        if (!existingMembership) {
          let baseline = db.getLatestAnyChannelTs(ch.id);
          if (baseline === '0') {
            try {
              const histRes = await slackCall(
                'conversations.history',
                token,
                { channel: ch.id, limit: 1 },
                { retries: 0, timeoutMs: 5000 }
              );
              const latestMsg = histRes?.messages?.[0];
              if (latestMsg?.ts) {
                baseline = String(latestMsg.ts);
              }
            } catch {
              // ignore transient baseline fetch failure
            }
          }
          if (baseline === '0') {
            baseline = `${Math.floor(Date.now() / 1000)}.000000`;
          }
          baselineTsByChannel.set(ch.id, baseline);
        }

        all.push({
          id: ch.id,
          name,
          kind,
          topic: ch.topic?.value || ch.purpose?.value || '',
          is_member: true,
          unread_count: 0,
          last_ts: '0',
          team_id: activeIdentity.teamId || '',
        });
      }

      cursor = res.response_metadata?.next_cursor || '';
      if (!cursor) break;
    }

    if (all.length > 0) {
      db.upsertChannels(all);
    }
    const reconcileRes = db.reconcileIdentityChannels(
      activeIdentity.id,
      all.map((c) => c.id),
      { baselineTsByChannel, removeDeparted }
    );
    return {
      ...reconcileRes,
      channels: listJoinedChannels(db, activeIdentity),
    };
  });
}

export async function listPublicChannelsForIdentity(db, identity, { maxPages = 3 } = {}) {
  if (!identity?.accessToken) {
    return { channels: [] };
  }

  return runWithIdentityToken(db, identity, async (token, activeIdentity) => {
    const joinedIds = new Set(listJoinedChannels(db, activeIdentity).map((c) => c.id));
    let cursor = '';
    const collected = [];

    for (let page = 0; page < maxPages; page += 1) {
      const res = await slackCall(
        'conversations.list',
        token,
        {
          types: 'public_channel',
          exclude_archived: true,
          limit: 200,
          cursor: cursor || undefined,
        },
        { retries: 0, timeoutMs: 8000 }
      );

      for (const ch of res.channels || []) {
        collected.push({
          id: ch.id,
          name: ch.name || ch.id,
          topic: ch.topic?.value || ch.purpose?.value || '',
          numMembers: Number(ch.num_members || 0),
          isMember: Boolean(ch.is_member) || joinedIds.has(ch.id),
        });
      }

      cursor = res.response_metadata?.next_cursor || '';
      if (!cursor) break;
    }

    collected.sort((a, b) => {
      if (a.isMember !== b.isMember) return a.isMember ? 1 : -1;
      return String(a.name).localeCompare(String(b.name));
    });

    return { channels: collected };
  });
}

export async function joinPublicChannelAsIdentity(db, identity, channelId) {
  const cleanId = String(channelId || '').trim();
  if (!cleanId) {
    throw new Error('缺少 channelId');
  }
  if (!identity?.accessToken) {
    return {
      ok: false,
      missingScope: false,
      error: 'missing_token',
      message: '当前身份缺少 Slack Token',
    };
  }

  try {
    return await runWithIdentityToken(db, identity, async (token) => {
      const res = await slackCall(
        'conversations.join',
        token,
        { channel: cleanId },
        { httpMethod: 'POST', retries: 0, timeoutMs: 8000 }
      );
      return {
        ok: true,
        channelId: cleanId,
        channelName: res?.channel?.name || '',
      };
    });
  } catch (err) {
    if (err?.slackError === 'missing_scope' || err?.slackError === 'not_allowed_token_type') {
      return {
        ok: false,
        missingScope: true,
        error: err.slackError,
        message: '当前 Bot 缺少 channels:join 权限',
      };
    }
    throw err;
  }
}

// conversations.leave errors a person can act on, in their words.
const LEAVE_ERRORS = {
  cant_leave_general: 'Slack 不允许退出全员频道。',
  cant_leave_permission_denied: '工作区管理员设置了不允许退出这个频道。',
  last_member: '它是这个频道最后一个成员，Slack 不允许退出。',
  user_is_restricted: '访客账号不能退出频道。',
  method_not_supported_for_channel_type: '这类会话不能退出。',
};

// Leaves a channel through conversations.leave and drops it from the
// identity's channels. A Bot needs channels:manage for a public channel and
// groups:write for a private one. Not being in the channel counts as left.
export async function leaveChannelAsIdentity(db, identity, channelId) {
  const cleanId = String(channelId || '').trim();
  if (!cleanId) {
    throw new Error('缺少 channelId');
  }
  if (!identity?.accessToken) {
    return { ok: false, missingScope: false, error: 'missing_token', message: '当前身份缺少 Slack Token' };
  }

  try {
    await runWithIdentityToken(db, identity, (token) =>
      slackCall(
        'conversations.leave',
        token,
        { channel: cleanId },
        { httpMethod: 'POST', retries: 0, timeoutMs: 8000 }
      )
    );
  } catch (err) {
    const code = err?.slackError || '';
    if (!err?.slackData?.not_in_channel) {
      if (code === 'missing_scope' || code === 'not_allowed_token_type') {
        return { ok: false, missingScope: true, error: code, message: '当前身份缺少退出频道的权限' };
      }
      if (LEAVE_ERRORS[code]) {
        return { ok: false, missingScope: false, error: code, message: LEAVE_ERRORS[code] };
      }
      throw err;
    }
  }

  db.removeIdentityChannel(identity.id, cleanId);
  return { ok: true, channelId: cleanId };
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

async function normalizeSlackMessages(
  db,
  token,
  channelId,
  rawMessages,
  source,
  { extraNamesMap = null } = {}
) {
  const userIds = new Set();
  for (const m of rawMessages) {
    if (m.user) userIds.add(m.user);
    const mentions = String(m.text || '').matchAll(/<@([A-Z0-9_]+)>/g);
    for (const match of mentions) {
      userIds.add(match[1]);
    }
  }

  const namesMap = new Map();
  if (extraNamesMap) {
    for (const [uid, label] of extraNamesMap.entries()) {
      if (uid && label) namesMap.set(uid, label);
    }
  }

  await Promise.all(
    Array.from(userIds).map(async (uid) => {
      const info = await resolveUserInfo(db, token, uid);
      const resolved = info.display_name || info.name || uid;
      if (resolved && resolved !== uid) {
        namesMap.set(uid, resolved);
      } else if (!namesMap.has(uid)) {
        namesMap.set(uid, uid);
      }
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
        (m.bot_id && namesMap.get(m.bot_id)) ||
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

async function syncHistoryWithToken(
  db,
  token,
  channelId,
  {
    limit = 40,
    oldest = null,
    syncUpdatedThreads = false,
    maxThreadsToSync = 3,
    retries = 2,
    timeoutMs = 10000,
    extraNamesMap = null,
  } = {}
) {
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
  const normalized = await normalizeSlackMessages(db, token, channelId, rawMsgs, 'poll', {
    extraNamesMap,
  });
  const { inserted: topInserted, messages: topNewlyInserted } = db.upsertMessages(normalized);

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
          const repNorm = await normalizeSlackMessages(
            db,
            token,
            channelId,
            repRes.messages || [],
            'thread_poll',
            { extraNamesMap }
          );
          const { inserted: repInserted, messages: repNew } = db.upsertMessages(repNorm);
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

export async function syncIdentityChannelHistory(
  db,
  cfg,
  identity,
  channelId,
  {
    limit = 40,
    oldest = null,
    syncUpdatedThreads = false,
    maxThreadsToSync = 5,
    retries = 1,
    timeoutMs = 10000,
  } = {}
) {
  if (identity?.kind === 'bot' && !getJoinedChannel(db, identity, channelId)) {
    return { fetched: 0, inserted: 0, newlyInserted: [], messages: [] };
  }
  if (!identity?.accessToken || !channelId) {
    return { fetched: 0, inserted: 0, newlyInserted: [], messages: db.listMessages(channelId, { limit }) };
  }

  const extraNamesMap = buildMentionDisplayMap(db, cfg);
  return runWithIdentityToken(db, identity, (token) =>
    syncHistoryWithToken(db, token, channelId, {
      limit,
      oldest,
      syncUpdatedThreads,
      maxThreadsToSync,
      retries,
      timeoutMs,
      extraNamesMap,
    })
  );
}

export async function syncIdentityThreadReplies(
  db,
  cfg,
  identity,
  channelId,
  threadTs,
  { limit = 100, retries = 0, timeoutMs = 8000 } = {}
) {
  if (identity?.kind === 'bot' && !getJoinedChannel(db, identity, channelId)) return [];
  if (!identity?.accessToken || !channelId || !threadTs) {
    return db.listThreadMessages(channelId, threadTs, { limit });
  }

  const extraNamesMap = buildMentionDisplayMap(db, cfg);
  return runWithIdentityToken(db, identity, async (token) => {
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

    const normalized = await normalizeSlackMessages(
      db,
      token,
      channelId,
      res.messages || [],
      'thread_poll',
      { extraNamesMap }
    );
    db.upsertMessages(normalized);
    return db.listThreadMessages(channelId, threadTs, { limit });
  });
}

// A Slack file the identity can see: files.info for its current metadata and
// links (and the files:read check), then the original or a thumbnail. Slack
// answers a download it refuses with its sign-in page, so HTML in place of a
// file counts as a refusal.
export async function fetchSlackFileAsIdentity(
  db,
  identity,
  fileId,
  { variant = 'original', maxBytes = 0, thumbWidth = 360, timeoutMs = 30000, local = null } = {}
) {
  return runWithIdentityToken(db, identity, async (token) => {
    const info = await slackCall('files.info', token, { file: fileId }, { retries: 1, timeoutMs: 10000 });
    const file = info.file || {};
    let url = '';
    if (variant === 'thumbnail') {
      url = pickThumbnail(file, thumbWidth)?.url || '';
    } else {
      url = file.url_private_download || file.url_private || '';
    }
    if (!url) return { file, bytes: null, mimetype: '' };
    if (variant === 'original' && maxBytes && Number(file.size) > maxBytes) {
      return { file, bytes: null, mimetype: '', tooLarge: true };
    }
    // A copy saved earlier skips the download; files.info above still checks access.
    const saved = local ? local(file) : null;
    if (saved) {
      const type = variant === 'thumbnail' ? '' : String(file.mimetype || '');
      return { file, bytes: saved, mimetype: type, saved: true };
    }
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'follow',
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) {
      const err = new Error(`Slack file download failed: HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const mimetype = String(res.headers.get('content-type') || file.mimetype || '').split(';')[0].trim();
    if (mimetype === 'text/html' && !/html/i.test(String(file.mimetype || ''))) {
      const err = new Error('Slack refused the file download');
      err.slackError = 'download_refused';
      throw err;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (maxBytes && bytes.length > maxBytes) {
      return { file, bytes: null, mimetype, tooLarge: true };
    }
    return { file, bytes, mimetype };
  });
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

    const extraAliases = Array.isArray(u.aliases) ? u.aliases : [];
    for (const candidateRaw of [u.display_name, u.name, ...extraAliases]) {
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

// Where a file was shared: one { channelId, ts } per message that carries it.
function fileShares(file) {
  return [file?.shares?.public, file?.shares?.private].flatMap((byChannel) =>
    Object.entries(byChannel || {}).flatMap(([channelId, list]) =>
      (Array.isArray(list) ? list : []).map((share) => ({ channelId, ts: String(share?.ts || '') }))
    )
  );
}

const UPLOAD_TIMEOUT_MS = 120000;

// Why Slack does not take a file, in words.
const UPLOAD_ERRORS = {
  file_uploads_disabled: '这个工作区关闭了上传文件。',
  file_uploads_except_images_disabled: '这个工作区只允许上传图片。',
  file_type_not_allowed: '这个工作区不允许上传这种类型的文件。',
  blocked_file_type: '这个工作区不允许上传这种类型的文件。',
  file_upload_size_restricted: '文件超过了这个工作区的大小限制。',
  storage_limit_reached: '这个工作区的文件空间已满。',
  file_upload_quota_exceeded: '这个账号本月的上传额度已用完。',
  slack_connect_blocked_file_type: '与外部组织共享的频道不接收这种类型的文件。',
  slack_connect_file_upload_sharing_blocked: '与外部组织共享的频道不允许上传文件。',
  posting_to_channel_denied: '这个身份不能在这个频道发消息。',
  not_in_channel: '这个身份还没有加入这个频道。',
};

// Slack takes a file in three steps: an address to upload to, the bytes, and one
// call that shares every file in a single message. Nothing shows up in the
// channel before the last step, so a file that fails leaves no half message.
async function shareFiles(token, identity, { channelId, text, threadTs, files }) {
  let uploaded;
  try {
    uploaded = await Promise.all(
      files.map(async ({ name, bytes }) => {
        const slot = await slackCall(
          'files.getUploadURLExternal',
          token,
          { filename: name, length: bytes.length },
          { httpMethod: 'POST', form: true }
        );
        const res = await fetch(slot.upload_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes,
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`上传「${name}」失败：HTTP ${res.status}`);
        return { id: String(slot.file_id), title: name };
      })
    );
    const share = { files: uploaded, channel_id: channelId };
    if (text) share.initial_comment = text;
    if (threadTs) share.thread_ts = threadTs;
    await slackCall('files.completeUploadExternal', token, share, { httpMethod: 'POST', timeoutMs: 30000 });
  } catch (err) {
    if (UPLOAD_ERRORS[err?.slackError]) err.message = `附件没有发出：${UPLOAD_ERRORS[err.slackError]}`;
    throw err;
  }
  return findSharedMessage(token, identity, { channelId, text, threadTs, uploaded });
}

// Slack answers before it posted the message: files.info names the message once
// it is there. Answers null when Slack takes longer, or the identity may not
// read files; the next sync brings the message then.
async function findSharedMessage(token, identity, { channelId, text, threadTs, uploaded }) {
  const readFile = (id) => slackCall('files.info', token, { file: id }, { retries: 0 }).then((res) => res.file);
  for (const waitMs of [0, 500, 1000, 1500, 2000, 3000]) {
    if (waitMs) await sleep(waitMs);
    let first;
    try {
      first = await readFile(uploaded[0].id);
    } catch (err) {
      if (err?.slackError === 'missing_scope') return null;
      continue;
    }
    const share = fileShares(first).find((s) => s.channelId === channelId && s.ts);
    if (!share) continue;
    const rest = await Promise.all(
      uploaded.slice(1).map(({ id, title }) => readFile(id).catch(() => ({ id, name: title })))
    );
    const message = { type: 'message', ts: share.ts, user: first.user || identity.userId, text, files: [first, ...rest] };
    if (identity.botId) message.bot_id = identity.botId;
    if (threadTs) message.thread_ts = threadTs;
    return { ts: share.ts, message };
  }
  return null;
}

// Sends text, files ({ name, bytes }) or both as one message, and caches it.
// Answers the cached row, or null when Slack took the files but has not posted
// their message yet.
export async function postMessageAsIdentity(
  db,
  cfg,
  identity,
  { channelId, text, threadTs = null, files = [], source = 'agent_sent' } = {}
) {
  const cleanText = String(text || '').trim();
  if (!channelId) throw new Error('channelId is required');
  if (!cleanText && files.length === 0) throw new Error('Message text cannot be empty');

  let users = buildKnownMentionUsers(db, cfg);
  if (users.length === 0 && /@[^\s]/.test(cleanText)) {
    await syncIdentityWorkspaceUsers(db, identity).catch(() => {});
    users = buildKnownMentionUsers(db, cfg);
  }
  const { slackText, displayText } = formatOutgoingMentions(cleanText, users);

  return runWithIdentityToken(db, identity, async (token, activeIdentity) => {
    let res;
    if (files.length > 0) {
      res = await shareFiles(token, activeIdentity, { channelId, text: slackText, threadTs, files });
      if (!res) return null;
    } else {
      const payload = {
        channel: channelId,
        text: slackText,
      };
      if (threadTs) {
        payload.thread_ts = threadTs;
      }
      res = await slackCall('chat.postMessage', token, payload, { httpMethod: 'POST' });
    }
    const ts = String(res.ts || (Date.now() / 1000).toFixed(6));
    const msgObj = res.message || {};
    const userId = msgObj.user || activeIdentity.userId || msgObj.bot_id || activeIdentity.botId || 'self';
    const userInfo = msgObj.user ? await resolveUserInfo(db, token, msgObj.user) : null;
    const resolvedName =
      (userInfo && userInfo.display_name && userInfo.display_name !== msgObj.user
        ? userInfo.display_name
        : '') ||
      activeIdentity.name ||
      msgObj.username ||
      msgObj.bot_profile?.name ||
      activeIdentity.handle ||
      userId;

    const record = {
      channel_id: channelId,
      ts,
      thread_ts: threadTs || null,
      user_id: userId,
      user_name: resolvedName,
      text: displayText || formatMessageText(msgObj),
      reply_count: 0,
      reactions: [],
      source,
      raw_json: JSON.stringify(res.message || res),
    };
    db.upsertMessages([record]);
    db.ensureIdentityChannel(activeIdentity.id, channelId);
    if (threadTs) {
      db.bumpParentReplyCount(channelId, threadTs);
    }
    return record;
  });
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

// A recalled message leaves its files behind in Slack. Deletes the ones the
// plugin uploaded with it, unless someone shared them elsewhere since, and
// answers the names of those that are still there.
async function deleteUploads(token, message, channelId) {
  if (!['agent_sent', 'ui_sent'].includes(message?.source)) return [];
  const kept = await Promise.all(
    (message.files || []).map(async ({ id, name }) => {
      try {
        const { file } = await slackCall('files.info', token, { file: id }, { retries: 0 });
        const elsewhere = fileShares(file).some((s) => s.channelId !== channelId || s.ts !== message.ts);
        if (elsewhere || file?.has_more_shares) return name;
        await slackCall('files.delete', token, { file: id }, { httpMethod: 'POST', retries: 1 });
        return '';
      } catch (err) {
        return ['file_not_found', 'file_deleted'].includes(err?.slackError) ? '' : name;
      }
    })
  );
  return kept.filter(Boolean);
}

export async function deleteMessageAsIdentity(db, cfg, identity, { channelId, ts } = {}) {
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(ts || '').trim();
  if (!cleanChannel) throw new Error('channelId is required');
  if (!cleanTs) throw new Error('ts is required');

  return runWithIdentityToken(db, identity, async (token) => {
    try {
      await slackCall(
        'chat.delete',
        token,
        { channel: cleanChannel, ts: cleanTs },
        { httpMethod: 'POST', retries: 0, timeoutMs: 8000 }
      );
    } catch (err) {
      if (err?.slackError === 'cant_delete_message') {
        throw new Error('无法撤回该消息：Slack 仅允许撤回该身份本人发送的消息');
      }
      if (err?.slackError !== 'message_not_found') {
        throw err;
      }
    }

    const filesKept = await deleteUploads(token, db.getMessage(cleanChannel, cleanTs), cleanChannel);
    const res = db.deleteMessage(cleanChannel, cleanTs);
    return { ok: true, channelId: cleanChannel, ts: cleanTs, ...res, filesKept };
  });
}

export async function searchMessagesAsIdentity(
  db,
  cfg,
  identity,
  query,
  { channelId = null, count = 20, useSlackApi = false } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery || !identity) {
    return { usedSlackApi: false, results: [] };
  }
  const joined = listJoinedChannels(db, identity);
  const joinedIds = joined.map((c) => c.id);
  const joinedIdSet = new Set(joinedIds);

  if (channelId && !joinedIdSet.has(channelId)) {
    return { usedSlackApi: false, results: [] };
  }

  if (useSlackApi && identity.kind === 'user' && identity.accessToken) {
    let apiQuery = cleanQuery;
    const targetCh = channelId ? joined.find((c) => c.id === channelId) : null;
    if (
      targetCh &&
      (targetCh.kind === 'public_channel' || targetCh.kind === 'private_channel') &&
      targetCh.name
    ) {
      const cleanName = String(targetCh.name).replace(/^#/, '').trim();
      if (cleanName) apiQuery = `in:${cleanName} ${cleanQuery}`;
    }

    return runWithIdentityToken(db, identity, async (token) => {
      const res = await slackCall('search.messages', token, {
        query: apiQuery,
        count: Math.max(1, Math.min(50, count)),
        sort: 'timestamp',
        sort_dir: 'desc',
      });
      const matches = res.messages?.matches || [];
      let results = matches
        .map((m) => ({
          channel_id: m.channel?.id || '',
          channel_name: m.channel?.name || m.channel?.id || '',
          ts: String(m.ts || ''),
          thread_ts: m.thread_ts || null,
          user_id: m.user || '',
          user_name: m.username || m.user || 'Unknown',
          text: m.text || '',
          permalink: m.permalink || '',
          source: 'slack_search',
        }))
        .filter((r) => joinedIdSet.has(r.channel_id));

      if (channelId) {
        results = results.filter((r) => r.channel_id === channelId);
      }

      return { usedSlackApi: true, results };
    });
  }

  return {
    usedSlackApi: false,
    results: db.searchMessages(cleanQuery, {
      channelId: channelId || null,
      channelIds: joinedIds,
      limit: count,
    }),
  };
}
