// Reading state for the model and the panels: identities, channels, the
// panel bootstrap state and message formatting.
import { deliversInBackgroundWhenBound } from '../hosts/index.mjs';
import {
  CONFIG_SCHEMA_DOCS,
  getIdentityById,
  getSafeAppFactorySummary,
  getSafeConfigSummary,
  getSafeIdentitySummary,
} from '../shared/config.mjs';
import { getScopeGap } from '../shared/bot-scopes.mjs';
import { getJoinedChannel, inboxKinds, listJoinedChannels, supportsConversation } from '../shared/conversations.mjs';
import { buildKnownMentionUsers } from '../shared/slack-api.mjs';
import { describeFile, isFilePlaceholder } from '../shared/slack-files.mjs';
import {
  ACTIVE_HOST,
  ACTIVE_POLL_MODE,
  CAPABILITIES_CATALOG,
  getScopedHostAdapters,
  HOST_UI,
  LEASE_TTL_MS,
  oauthManager,
  pluginVersion,
} from './context.mjs';
import { belongsToThread, currentThread, threadIdentity } from './thread-context.mjs';

export function formatSlackTs(ts) {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return String(ts || '');
  return new Date(sec * 1000).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatMessagesMarkdown(channel, messages, threadTs = null) {
  const title = channel ? `${channel.name} (${channel.id})` : 'Unknown Channel';
  const header = threadTs
    ? `Slack Thread in ${title} [thread_ts: ${threadTs}]`
    : `Slack Channel: ${title}`;
  if (!messages || messages.length === 0) {
    return `${header}\n\n(No messages cached yet.)`;
  }
  const lines = messages.map((m) => {
    const time = formatSlackTs(m.ts);
    const replyTag = m.reply_count > 0 ? ` [${m.reply_count} replies, thread_ts=${m.ts}]` : '';
    const hasFiles = Array.isArray(m.files) && m.files.length > 0;
    const files = hasFiles ? `[files: ${m.files.map(describeFile).join('; ')}]` : '';
    const text = isFilePlaceholder(m.text, m.files) ? '' : m.text;
    const body = [text, files].filter(Boolean).join(' ');
    return `- [${time}] ${m.user_name}: ${body}${replyTag} (ts=${m.ts})`;
  });
  return `${header}\n\n${lines.join('\n')}`;
}

export function getSidecarHealth(db) {
  const hb = db.getKv('sidecar_heartbeat', null);
  if (!hb) {
    return {
      running: false,
      status: 'not_started',
      mode: 'unknown',
      userPollerActive: false,
      identityCount: 0,
      activeIdentityCount: 0,
      activeChannelCount: 0,
      lastEventAt: 0,
      lastError: '',
      updatedAt: 0,
    };
  }
  const stale = Date.now() - Number(hb.updatedAt || 0) > 20000;
  return {
    ...hb,
    running: !stale && hb.status !== 'stopped',
    stale,
  };
}

export function visibleInbox(db, identity, options) {
  if (!identity) return [];
  return db.listIdentityInbox(identity.id, { ...options, channelKinds: inboxKinds(identity) });
}

export function buildRuntimeIdentities(db, cfg) {
  const leases = new Map(
    db.listIdentityLeases({ ttlMs: LEASE_TTL_MS }).map((l) => [l.identity_id, l])
  );
  return (cfg.identities || []).map((ident) => {
    const channels = listJoinedChannels(db, ident);
    const lease = leases.get(ident.id) || null;
    const authNotice = db.getKv(`identity_auth_notice:${ident.id}`, null);
    const pendingInboxCount = db.countPendingInbox(ident.id, inboxKinds(ident));
    return getSafeIdentitySummary(ident, {
      lease,
      authNotice,
      scopeGap: getScopeGap(db, ident),
      channelCount: channels.length,
      unmutedChannelCount: channels.filter((c) => !c.muted).length,
      pendingInboxCount,
    });
  });
}

export function resolveModelIdentity(cfg, identityId) {
  const thread = currentThread();
  const owner = threadIdentity(cfg);
  const reqId = String(identityId || '').trim().toLowerCase();
  if (thread && (!owner || (reqId && reqId !== owner.id))) {
    return { error: '当前对话未绑定此 Slack 身份，请先在侧栏选择或授权。' };
  }
  if (owner) return { identity: owner };
  const list = cfg?.identities || [];
  if (reqId) {
    const found = getIdentityById(cfg, reqId);
    if (!found) {
      return {
        error: `Identity "${identityId}" not found. Call slack_list_identities to see valid IDs.`,
      };
    }
    return { identity: found };
  }
  if (list.length === 1) {
    return { identity: list[0] };
  }
  if (list.length === 0) {
    return {
      error: 'No Slack identity configured yet. Open the Slack Sidebar to bind or authorize a Bot or Slack account.',
    };
  }
  const available = list.map((i) => `${i.id} (${i.kind}: @${i.name})`).join(', ');
  return {
    error: `Multiple Slack identities are configured; specify identityId explicitly. Available: ${available}`,
  };
}

export function resolveIdentityChannel(db, identity, { channelId, channelName } = {}) {
  const identityId = identity.id;
  if (channelId) {
    return getJoinedChannel(db, identity, channelId);
  }
  if (channelName) {
    const channel = db.findIdentityChannelByName(identityId, channelName);
    return channel && supportsConversation(identity, channel.kind) ? channel : null;
  }
  const lease = db.getIdentityLease(identityId, { ttlMs: LEASE_TTL_MS });
  const lastView = db.getLastIdentityView(identityId);
  const candidateId =
    (lease?.active && lease.active_channel_id) || lastView?.channelId || null;
  if (candidateId) {
    const ch = getJoinedChannel(db, identity, candidateId);
    if (ch) return ch;
  }
  const all = listJoinedChannels(db, identity);
  return all[0] || null;
}

export function listDeliverablePaneWakeups(db, identity) {
  if (!identity || !identity.enabled || !identity.wakeup?.enabled) return [];
  if (deliversInBackgroundWhenBound(identity.target)) return [];
  const items = db.listPendingInboxItems(identity.id, {
    channelKinds: inboxKinds(identity),
    statuses: ['pending', 'pending_pane'],
    limit: 10,
  });
  if (items.length === 0) return [];

  const cooldownMs = Math.max(0, Number(identity.wakeup?.cooldownSec || 0)) * 1000;
  const now = Date.now();
  const out = [];
  for (const item of items) {
    if (cooldownMs > 0) {
      const lastAt = db.getLastIdentityWakeupAt(identity.id, item.channel_id);
      if (lastAt && now - lastAt < cooldownMs) {
        continue;
      }
    }
    out.push({
      id: item.id,
      identityId: item.identity_id,
      channelId: item.channel_id,
      ts: item.ts,
      threadTs: item.thread_ts || null,
      senderName: item.sender_name || '',
      matchedRule: item.matched_rule,
      prompt: item.prompt,
    });
  }
  return out;
}

export function toSelfIdentity(ident) {
  if (!ident) return null;
  return {
    userId: ident.userId || '',
    botId: ident.botId || '',
    name: ident.handle || ident.name || ident.id,
    displayName: ident.name || ident.handle || ident.id,
    handle: ident.handle || ident.name || ident.id,
    realName: '',
  };
}

export async function buildUiState(db, cfg, { paneId = null, identityId = null, limit = 60 } = {}) {
  const sidecar = getSidecarHealth(db);
  const hostAdapters = getScopedHostAdapters(cfg);
  const appFactory = getSafeAppFactorySummary(
    cfg.appFactory,
    db.getKv('factory_auth_notice', null)
  );
  const identities = buildRuntimeIdentities(db, cfg);
  const users = buildKnownMentionUsers(db, cfg);
  const safeConfig = getSafeConfigSummary(cfg);
  const oauthStatus = oauthManager.getStatus();

  const reqId = String(identityId || '').trim().toLowerCase();
  const requested = reqId ? getIdentityById(cfg, reqId) : null;
  const rawBound = currentThread() && !belongsToThread(requested) ? null : requested;

  if (!rawBound) {
    return {
      stage: 'unbound',
      pluginVersion,
      boundIdentity: null,
      identities,
      channels: [],
      users,
      activeView: { channelId: null, threadTs: null },
      activeChannel: null,
      messages: [],
      threadMessages: [],
      latestChannelTs: '0',
      selfIdentity: null,
      inboxItems: [],
      pendingWakeups: [],
      blockedThreads: [],
      authNotice: null,
      appFactory,
      sidecar,
      activeHostId: ACTIVE_HOST,
      pollMode: ACTIVE_POLL_MODE,
      hostProfile: HOST_UI,
      hostAdapters,
      oauthStatus,
      config: safeConfig,
      configSchema: CONFIG_SCHEMA_DOCS,
      capabilities: CAPABILITIES_CATALOG,
      seq: db.getSyncSeq(),
    };
  }

  const channels = listJoinedChannels(db, rawBound);
  const stage = channels.length ? 'active' : 'wait_channel';

  const lease = db.getIdentityLease(rawBound.id, { ttlMs: LEASE_TTL_MS });
  const lastView = db.getLastIdentityView(rawBound.id);
  let activeChannelId =
    (lease?.active && lease.active_channel_id) || lastView?.channelId || null;
  let activeThreadTs =
    lease?.active && lease.active_channel_id
      ? lease.active_thread_ts || null
      : lastView?.threadTs || null;

  if (!activeChannelId || !channels.some((c) => c.id === activeChannelId)) {
    activeChannelId = channels[0]?.id || null;
    activeThreadTs = null;
  }

  const activeView = { channelId: activeChannelId, threadTs: activeThreadTs };
  if (activeChannelId !== lastView?.channelId) {
    db.setLastIdentityView(rawBound.id, activeChannelId, activeThreadTs);
  }
  if (paneId && lease?.pane_id === paneId) {
    db.touchIdentityLease(rawBound.id, paneId, {
      activeChannelId,
      activeThreadTs,
      ttlMs: LEASE_TTL_MS,
    });
  }

  const activeChannel = channels.find((c) => c.id === activeChannelId) || null;
  const messages = activeChannel ? db.listMessages(activeChannel.id, { limit }) : [];
  const threadMessages =
    activeChannel && activeThreadTs
      ? db.listThreadMessages(activeChannel.id, activeThreadTs)
      : [];

  const authNotice = db.getKv(`identity_auth_notice:${rawBound.id}`, null);
  const inboxItems = visibleInbox(db, rawBound, { limit: 20 });
  const pendingWakeups = listDeliverablePaneWakeups(db, rawBound);
  const blockedThreads = visibleInbox(db, rawBound, {
    statuses: ['blocked_hop_limit'],
    limit: 10,
  });

  const boundIdentity =
    identities.find((i) => i.id === rawBound.id) ||
    getSafeIdentitySummary(rawBound, {
      lease,
      authNotice,
      scopeGap: getScopeGap(db, rawBound),
      channelCount: channels.length,
      unmutedChannelCount: channels.filter((c) => !c.muted).length,
      pendingInboxCount: db.countPendingInbox(rawBound.id, inboxKinds(rawBound)),
    });

  return {
    stage,
    pluginVersion,
    boundIdentity,
    identities,
    channels,
    users,
    activeView,
    activeChannel,
    messages,
    threadMessages,
    latestChannelTs: activeChannel ? db.getLatestAnyChannelTs(activeChannel.id) : '0',
    selfIdentity: toSelfIdentity(rawBound),
    inboxItems,
    pendingWakeups,
    blockedThreads,
    authNotice,
    appFactory,
    sidecar,
    activeHostId: ACTIVE_HOST,
    pollMode: ACTIVE_POLL_MODE,
    hostProfile: HOST_UI,
    hostAdapters,
    oauthStatus,
    config: safeConfig,
    configSchema: CONFIG_SCHEMA_DOCS,
    capabilities: CAPABILITIES_CATALOG,
    seq: db.getSyncSeq(),
  };
}
