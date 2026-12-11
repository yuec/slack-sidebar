import { ensureFreshIdentityToken, ensureFreshUserToken } from './oauth.mjs';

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

export function pickUserToken(cfg) {
  return cfg?.userToken ? { token: cfg.userToken, kind: 'user' } : { token: '', kind: 'none' };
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

async function runWithFreshToken(db, cfg, fn) {
  let activeCfg = cfg;
  if (db && activeCfg?.refreshToken) {
    try {
      activeCfg = await ensureFreshUserToken(db);
    } catch (err) {
      if (['invalid_grant', 'token_revoked', 'account_inactive'].includes(err?.slackError || '')) {
        throw new Error('Slack 登录凭证已过期，请点击「重新登录」完成授权。');
      }
    }
  }
  const initialToken = pickUserToken(activeCfg).token;
  if (!initialToken) {
    throw new Error('请先使用 Slack 一键登录');
  }
  try {
    return await fn(initialToken, activeCfg);
  } catch (err) {
    if (err?.slackError === 'token_expired' && db && activeCfg?.refreshToken) {
      const refreshedCfg = await ensureFreshUserToken(db, { force: true });
      const nextToken = pickUserToken(refreshedCfg).token;
      if (!nextToken) {
        throw new Error('Slack 登录凭证已过期，请点击「重新登录」完成授权。');
      }
      return await fn(nextToken, refreshedCfg);
    }
    throw err;
  }
}

export async function runWithIdentityToken(db, identity, fn) {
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

export async function authTest(token) {
  if (!token) return null;
  return slackCall('auth.test', token, {}, { httpMethod: 'POST' });
}

export async function verifyIdentityToken(accessToken) {
  const token = String(accessToken || '').trim();
  if (!token) {
    throw new Error('Slack Token 不能为空');
  }
  const res = await authTest(token);
  if (!res || !res.user_id) {
    throw new Error('Slack auth.test 未返回有效的 user_id');
  }
  return {
    userId: String(res.user_id || '').trim(),
    botId: String(res.bot_id || '').trim(),
    userName: String(res.user || '').trim(),
    teamId: String(res.team_id || '').trim(),
    teamName: String(res.team || '').trim(),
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

export function buildMentionDisplayMap(db, cfg) {
  const map = db ? db.getUserDisplayMap() : new Map();
  for (const ident of cfg?.identities || []) {
    if (!ident || !ident.userId) continue;
    if (!map.has(ident.userId) || ident.name) {
      map.set(ident.userId, ident.name || ident.handle || ident.userId);
    }
  }
  return map;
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

export async function syncWorkspaceUsers(db, cfg, { maxPages = 5 } = {}) {
  if (!pickUserToken(cfg).token) {
    return { count: 0, changed: [] };
  }
  return runWithFreshToken(db, cfg, (token) => syncWorkspaceUsersWithToken(db, token, { maxPages }));
}

export async function syncIdentityWorkspaceUsers(db, identity, { maxPages = 5 } = {}) {
  if (!identity || !identity.accessToken) {
    return { count: 0, changed: [] };
  }
  return runWithIdentityToken(db, identity, (token) =>
    syncWorkspaceUsersWithToken(db, token, { maxPages })
  );
}

export async function syncChannels(db, cfg, { maxPages = 3 } = {}) {
  if (!pickUserToken(cfg).token) {
    return db.listChannels();
  }

  return runWithFreshToken(db, cfg, async (token) => {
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
  });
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
    return { newlyJoined: [], removed: [], total: 0, channels: db.listIdentityChannels(identity.id) };
  }

  return runWithIdentityToken(db, identity, async (token, activeIdentity) => {
    const types = 'public_channel,private_channel,mpim,im';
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
      channels: db.listIdentityChannels(activeIdentity.id),
    };
  });
}

export async function listPublicChannelsForIdentity(db, identity, { maxPages = 3 } = {}) {
  if (!identity?.accessToken) {
    return { channels: [] };
  }

  return runWithIdentityToken(db, identity, async (token, activeIdentity) => {
    const joinedIds = new Set(db.listIdentityChannels(activeIdentity.id).map((c) => c.id));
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
    incrementUnread = false,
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
          const repNorm = await normalizeSlackMessages(
            db,
            token,
            channelId,
            repRes.messages || [],
            'thread_poll',
            { extraNamesMap }
          );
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
  if (!pickUserToken(cfg).token || !channelId) {
    return { fetched: 0, inserted: 0, newlyInserted: [], messages: db.listMessages(channelId, { limit }) };
  }

  return runWithFreshToken(db, cfg, (token) =>
    syncHistoryWithToken(db, token, channelId, {
      limit,
      oldest,
      incrementUnread,
      syncUpdatedThreads,
      maxThreadsToSync,
      retries,
      timeoutMs,
    })
  );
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
  if (!identity?.accessToken || !channelId) {
    return { fetched: 0, inserted: 0, newlyInserted: [], messages: db.listMessages(channelId, { limit }) };
  }

  const extraNamesMap = buildMentionDisplayMap(db, cfg);
  return runWithIdentityToken(db, identity, (token) =>
    syncHistoryWithToken(db, token, channelId, {
      limit,
      oldest,
      incrementUnread: false,
      syncUpdatedThreads,
      maxThreadsToSync,
      retries,
      timeoutMs,
      extraNamesMap,
    })
  );
}

export async function syncThreadReplies(
  db,
  cfg,
  channelId,
  threadTs,
  { limit = 100, retries = 0, timeoutMs = 8000 } = {}
) {
  if (!pickUserToken(cfg).token || !channelId || !threadTs) {
    return db.listThreadMessages(channelId, threadTs, { limit });
  }

  return runWithFreshToken(db, cfg, async (token) => {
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
  });
}

export async function syncIdentityThreadReplies(
  db,
  cfg,
  identity,
  channelId,
  threadTs,
  { limit = 100, retries = 0, timeoutMs = 8000 } = {}
) {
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
    db.upsertMessages(normalized, { incrementUnreadForInactive: false });
    return db.listThreadMessages(channelId, threadTs, { limit });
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

export async function postMessage(db, cfg, { channelId, text, threadTs = null } = {}) {
  const cleanText = String(text || '').trim();
  if (!channelId) throw new Error('channelId is required');
  if (!cleanText) throw new Error('Message text cannot be empty');

  let users = buildKnownMentionUsers(db, cfg);
  if (users.length === 0 && /@[^\s]/.test(cleanText)) {
    await syncWorkspaceUsers(db, cfg).catch(() => {});
    users = buildKnownMentionUsers(db, cfg);
  }
  const { slackText, displayText } = formatOutgoingMentions(cleanText, users);

  return runWithFreshToken(db, cfg, async (token) => {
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
    const userId = msgObj.user || msgObj.bot_id || 'self';
    const userInfo = msgObj.user ? await resolveUserInfo(db, token, msgObj.user) : null;

    const record = {
      channel_id: channelId,
      ts,
      thread_ts: threadTs || null,
      user_id: userId,
      user_name: userInfo?.display_name || msgObj.username || msgObj.bot_profile?.name || 'You',
      text: displayText,
      reply_count: 0,
      reactions: [],
      source: 'sent',
      raw_json: JSON.stringify(res.message || res),
    };
    db.upsertMessages([record], { incrementUnreadForInactive: false });
    if (threadTs) {
      db.bumpParentReplyCount(channelId, threadTs);
    }
    return record;
  });
}

export async function postMessageAsIdentity(
  db,
  cfg,
  identity,
  { channelId, text, threadTs = null, source = 'agent_sent' } = {}
) {
  const cleanText = String(text || '').trim();
  if (!channelId) throw new Error('channelId is required');
  if (!cleanText) throw new Error('Message text cannot be empty');

  let users = buildKnownMentionUsers(db, cfg);
  if (users.length === 0 && /@[^\s]/.test(cleanText)) {
    await syncIdentityWorkspaceUsers(db, identity).catch(() => {});
    users = buildKnownMentionUsers(db, cfg);
  }
  const { slackText, displayText } = formatOutgoingMentions(cleanText, users);

  return runWithIdentityToken(db, identity, async (token, activeIdentity) => {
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
      text: displayText,
      reply_count: 0,
      reactions: [],
      source,
      raw_json: JSON.stringify(res.message || res),
    };
    db.upsertMessages([record], { incrementUnreadForInactive: false });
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

export async function deleteMessage(db, cfg, { channelId, ts } = {}) {
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(ts || '').trim();
  if (!cleanChannel) throw new Error('channelId is required');
  if (!cleanTs) throw new Error('ts is required');

  return runWithFreshToken(db, cfg, async (token) => {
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
  });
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

    const res = db.deleteMessage(cleanChannel, cleanTs);
    return { ok: true, channelId: cleanChannel, ts: cleanTs, ...res };
  });
}

export async function searchSlackApiMessages(db, cfg, query, { count = 20 } = {}) {
  if (!cfg.userToken) {
    return { usedSlackApi: false, results: db.searchMessages(query, { limit: count }) };
  }
  return runWithFreshToken(db, cfg, async (token) => {
    const res = await slackCall('search.messages', token, {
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
  const joined = db.listIdentityChannels(identity.id);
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
