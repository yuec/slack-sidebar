import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getIdentityById, loadConfig } from '../shared/config.mjs';
import { closeDb, getDb } from '../shared/db.mjs';
import { ensureFreshConfigToken, ensureFreshIdentityToken } from '../shared/oauth.mjs';
import { getAgentApiResolution } from '../shared/paths.mjs';
import {
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityWorkspaceUsers,
  verifyIdentityToken,
} from '../shared/slack-api.mjs';
import {
  buildIdentityWakeupPrompt,
  buildWakeupPrompt,
  evaluateIdentityWakeupMatch,
  evaluateWakeupMatch,
  isMessageFromIdentity,
} from '../shared/wakeup-matcher.mjs';

export { buildWakeupPrompt, evaluateWakeupMatch };

const execFileAsync = promisify(execFile);

function logSidecar(level, msg, extra = '') {
  const line = `[slack-sidecar ${new Date().toISOString()}] [${level}] ${msg}${extra ? ` ${extra}` : ''}`;
  process.stderr.write(`${line}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function maybeWakeAgent(
  db,
  cfg,
  msg,
  { selfIdentity = null, selfUserId = '', execFn = execFileAsync } = {}
) {
  const effectiveSelf =
    selfIdentity ||
    db.getKv('self_identity', null) ||
    (selfUserId ? { userId: selfUserId, name: '', displayName: '', realName: '' } : null);

  if (cfg?.wakeup?.mode === 'active-pane') {
    return { triggered: false, reason: 'handled_by_active_pane' };
  }

  const channel = db.getChannel(msg.channel_id);
  const verdict = evaluateWakeupMatch(cfg, msg, {
    channel,
    selfIdentity: effectiveSelf,
  });
  if (!verdict.matched) {
    return { triggered: false, reason: verdict.reason };
  }

  const mode =
    cfg.wakeup.mode === 'send-message' && cfg.wakeup.targetConversationId
      ? 'send-message'
      : 'new-conversation';

  if (mode === 'send-message' && cfg.wakeup.activeChannelOnly !== false) {
    const activePaneChannels = new Set(db.listActivePaneChannelIds(30000));
    const fallbackActive = db.getActiveView()?.channelId;
    if (fallbackActive) activePaneChannels.add(fallbackActive);
    if (!activePaneChannels.has(msg.channel_id)) {
      return { triggered: false, reason: 'not_active_channel' };
    }
  }

  const cooldownMs = Math.max(0, Number(cfg.wakeup.cooldownSec || 0)) * 1000;
  if (cooldownMs > 0) {
    const lastAt = db.getLastWakeupAtForChannel(msg.channel_id);
    if (lastAt && Date.now() - lastAt < cooldownMs) {
      return { triggered: false, reason: 'cooldown_active' };
    }
  }

  const targetId = mode === 'send-message' ? cfg.wakeup.targetConversationId : '';

  const claimed = db.tryInsertWakeupClaim({
    channelId: msg.channel_id,
    ts: msg.ts,
    matchedRule: verdict.rule,
    mode,
    targetConversationId: targetId,
  });
  if (!claimed) {
    return { triggered: false, reason: 'already_processed' };
  }

  const prompt = buildWakeupPrompt(msg, channel, verdict.rule);
  const bin = process.env.SLACK_SIDEBAR_AGENTAPI_BIN || getAgentApiResolution().bin;
  const args =
    mode === 'send-message'
      ? ['send-message', '--as-user', targetId, prompt]
      : ['new-conversation', prompt];

  try {
    const result = await execFn(bin, args, { timeout: 30000 });
    const out = String(result?.stdout || result?.stderr || 'ok').trim();
    db.updateWakeupStatus(msg.channel_id, msg.ts, 'sent', out || 'dispatched');
    return { triggered: true, mode, rule: verdict.rule, detail: out };
  } catch (err) {
    const detail = err?.stderr || err?.message || String(err);
    db.updateWakeupStatus(msg.channel_id, msg.ts, 'failed', detail);
    logSidecar('WARN', 'agentapi dispatch failed', detail);
    return { triggered: false, reason: 'exec_failed', detail };
  }
}

export function evaluateAndEnqueueIdentityInbox(
  db,
  cfg,
  { leaseTtlMs = 15000, nowMs = Date.now() } = {}
) {
  const configuredIdentities = Array.isArray(cfg?.identities) ? cfg.identities : [];
  const activeIdentities = configuredIdentities.filter((i) => i && i.enabled);

  if (activeIdentities.length === 0) {
    return { enqueued: 0, blocked: 0 };
  }

  const automatedUserIds = new Set();
  const automatedBotIds = new Set();
  for (const ident of configuredIdentities) {
    if (ident?.kind === 'bot') {
      if (ident.userId) automatedUserIds.add(ident.userId);
      if (ident.botId) automatedBotIds.add(ident.botId);
    }
  }
  for (const u of db.listUsers({ includeBots: true })) {
    if (u?.is_bot && u.id) {
      automatedUserIds.add(u.id);
    }
  }

  let enqueued = 0;
  let blocked = 0;

  for (const identity of activeIdentities) {
    const lease = db.getIdentityLease(identity.id, { ttlMs: leaseTtlMs, nowMs });
    const activeChannelId = lease?.active
      ? lease.active_channel_id
      : db.getLastIdentityView(identity.id)?.channelId || null;
    const memberships = db.listIdentityChannels(identity.id);

    for (const membership of memberships) {
      const rows = db.listMessagesAfter(membership.id, membership.cursor_ts || '0', { limit: 50 });
      if (rows.length === 0) continue;

      let maxScannedTs = membership.cursor_ts || '0';
      for (const msg of rows) {
        if (msg.ts > maxScannedTs) {
          maxScannedTs = msg.ts;
        }

        const isViewingThisChannel = Boolean(lease?.active && lease.active_channel_id === membership.id);
        if (!isMessageFromIdentity(identity, msg) && !isViewingThisChannel && msg.source !== 'ui_sent') {
          db.incrementIdentityChannelUnread(identity.id, membership.id, 1);
        }

        const threadRoot = msg.thread_ts && msg.thread_ts !== msg.ts ? msg.thread_ts : null;
        const trailingAutomatedCount = db.countTrailingAutomatedMessages(
          membership.id,
          threadRoot,
          msg.ts,
          { automatedUserIds, automatedBotIds }
        );

        const verdict = evaluateIdentityWakeupMatch(identity, msg, {
          channel: membership,
          membership,
          activeChannelId,
          trailingAutomatedCount,
          automatedUserIds,
          automatedBotIds,
        });

        if (verdict.blocked) {
          const prompt = buildIdentityWakeupPrompt(identity, msg, membership, verdict.rule, {
            hop: verdict.hop,
            maxHops: verdict.maxHops,
          });
          const ins = db.enqueueIdentityInbox({
            identityId: identity.id,
            channelId: membership.id,
            ts: msg.ts,
            threadTs: threadRoot,
            senderName: msg.user_name || msg.user_id || '',
            matchedRule: verdict.rule,
            prompt,
            status: 'blocked_hop_limit',
            detail: `连续自动化消息已达上限 (${verdict.hop}/${verdict.maxHops})，等待人类介入重置`,
            nowMs,
          });
          if (ins.inserted) blocked += 1;
        } else if (verdict.matched) {
          const prompt = buildIdentityWakeupPrompt(identity, msg, membership, verdict.rule, {
            hop: verdict.hop,
            maxHops: verdict.maxHops,
          });
          const ins = db.enqueueIdentityInbox({
            identityId: identity.id,
            channelId: membership.id,
            ts: msg.ts,
            threadTs: threadRoot,
            senderName: msg.user_name || msg.user_id || '',
            matchedRule: verdict.rule,
            prompt,
            status: 'pending',
            nowMs,
          });
          if (ins.inserted) enqueued += 1;
        }
      }

      db.updateIdentityChannelCursor(identity.id, membership.id, maxScannedTs);
    }
  }

  return { enqueued, blocked };
}

export async function dispatchOfflineInboxItems(
  db,
  cfg,
  { leaseTtlMs = 15000, nowMs = Date.now(), execFn = null } = {}
) {
  db.reclaimStaleInboxClaims(45000, nowMs);
  const agentApi = execFn
    ? { bin: process.env.SLACK_SIDEBAR_AGENTAPI_BIN || getAgentApiResolution().bin, found: true }
    : getAgentApiResolution();

  const items = db.listPendingInboxItems(null, {
    statuses: ['pending', 'pending_pane'],
    limit: 30,
  });

  let dispatched = 0;
  let deferred = 0;

  for (const item of items) {
    const identity = getIdentityById(cfg, item.identity_id);

    if (!identity || !identity.enabled || !identity.wakeup?.enabled) {
      db.finishInboxItem(item.id, 'dismissed', {
        detail: '身份已移除或未启用唤醒',
        nowMs,
      });
      continue;
    }

    const cooldownMs = Math.max(0, Number(identity.wakeup?.cooldownSec || 0)) * 1000;
    if (cooldownMs > 0) {
      const lastAt = db.getLastIdentityWakeupAt(identity.id, item.channel_id);
      if (lastAt && nowMs - lastAt < cooldownMs) {
        deferred += 1;
        continue;
      }
    }

    const lease = db.getIdentityLease(identity.id, { ttlMs: leaseTtlMs, nowMs });
    if (lease?.active) {
      if (item.status === 'pending') {
        db.finishInboxItem(item.id, 'pending_pane', {
          deliveryMode: 'pane',
          detail: '等待当前在线侧栏认领',
          nowMs,
        });
      }
      continue;
    }

    if (identity.boundConversationId) {
      if (!execFn && !agentApi.found) {
        if (item.status !== 'pending_pane') {
          db.finishInboxItem(item.id, 'pending_pane', {
            detail: '侧栏离线且未检测到 agentapi，打开对应会话后将立即投递',
            nowMs,
          });
        }
        continue;
      }

      const claimed = db.tryClaimInboxItem(item.id, {
        deliveryMode: 'agentapi',
        targetConversationId: identity.boundConversationId,
        allowedStatuses: ['pending', 'pending_pane'],
        nowMs,
      });
      if (!claimed) continue;

      try {
        const runner = execFn || execFileAsync;
        const result = await runner(
          agentApi.bin,
          ['send-message', '--as-user', identity.boundConversationId, item.prompt],
          { timeout: 30000 }
        );
        const out = String(result?.stdout || result?.stderr || 'dispatched via agentapi').trim();
        db.finishInboxItem(item.id, 'sent', {
          deliveryMode: 'agentapi',
          targetConversationId: identity.boundConversationId,
          detail: out || 'dispatched via agentapi',
          nowMs: Date.now(),
        });
        dispatched += 1;
      } catch (err) {
        const detail = err?.stderr || err?.message || String(err);
        db.finishInboxItem(item.id, 'failed', {
          deliveryMode: 'agentapi',
          targetConversationId: identity.boundConversationId,
          detail,
          nowMs: Date.now(),
        });
        logSidecar('WARN', `agentapi dispatch failed (${identity.id})`, detail);
      }
    } else if (item.status !== 'pending_pane') {
      db.finishInboxItem(item.id, 'pending_pane', {
        detail: '侧栏离线且未绑定 Conversation ID，打开对应会话后将自动投递',
        nowMs,
      });
    }
  }

  return { dispatched, deferred };
}

export async function runRealtimeSidecar() {
  const db = getDb();
  let cfg = loadConfig();

  let stopped = false;
  let currentStatus = 'starting';
  let userPollerActive = false;
  let lastEventAt = 0;
  let lastError = '';
  let didReconcileStartup = false;
  let lastFactoryRefreshAt = 0;
  let lastBgPollAt = 0;
  let roundRobinTick = 0;

  const lastUserSyncByTeam = new Map();
  const lastChannelSyncByIdentity = new Map();

  function writeHeartbeat(status = currentStatus) {
    currentStatus = status;
    const latestCfg = cfg || loadConfig();
    const activeIdentities = (latestCfg.identities || []).filter((i) => i.enabled && i.accessToken);
    const activeChannelIds = new Set(
      db.listAllIdentityChannelMemberships().map((m) => m.channel_id)
    );
    db.setKv('sidecar_heartbeat', {
      pid: process.pid,
      status: currentStatus,
      mode: 'live',
      userPollerActive,
      identityCount: (latestCfg.identities || []).length,
      activeIdentityCount: activeIdentities.length,
      activeChannelCount: activeChannelIds.size,
      agentApi: getAgentApiResolution(),
      lastEventAt,
      lastError,
      updatedAt: Date.now(),
    });
  }

  writeHeartbeat('starting');

  async function pollTick() {
    cfg = loadConfig();
    const now = Date.now();

    const enabledIdentities = (cfg.identities || []).filter((i) => i.enabled && i.accessToken);
    if (enabledIdentities.length === 0) {
      userPollerActive = false;
      writeHeartbeat('idle_no_identity');
      return;
    }

    if (cfg.appFactory?.configRefreshToken && now - lastFactoryRefreshAt >= 60 * 1000) {
      lastFactoryRefreshAt = now;
      try {
        await ensureFreshConfigToken(db, { bufferMs: 30 * 60 * 1000 });
      } catch (err) {
        lastError = `appFactory token refresh failed: ${err.message}`;
        logSidecar('WARN', lastError);
      }
    }

    userPollerActive = true;
    const usableIdentities = [];

    for (const ident of enabledIdentities) {
      if (stopped) break;
      let activeIdent = ident;
      try {
        if (ident.refreshToken) {
          activeIdent = (await ensureFreshIdentityToken(db, ident.id)) || ident;
        }
        if (!activeIdent.userId) {
          const verified = await verifyIdentityToken(activeIdent.accessToken).catch(() => null);
          if (verified?.userId) {
            activeIdent = { ...activeIdent, ...verified };
          }
        }
        usableIdentities.push(activeIdent);
      } catch (err) {
        lastError = `identity(${ident.id}) token refresh failed: ${err.message}`;
        logSidecar('WARN', lastError);
      }
    }

    cfg = loadConfig();

    const teamKey = (ident) => ident.teamId || ident.id;
    for (const ident of usableIdentities) {
      if (stopped) break;
      const tKey = teamKey(ident);
      const prevUserSync = lastUserSyncByTeam.get(tKey) || 0;
      if (now - prevUserSync >= 60 * 1000) {
        try {
          const userSyncRes = await syncIdentityWorkspaceUsers(db, ident);
          lastUserSyncByTeam.set(tKey, now);
          if (!didReconcileStartup) {
            db.reconcileAllCachedUserNames();
            didReconcileStartup = true;
          }
          if (userSyncRes.changed.length > 0) {
            lastChannelSyncByIdentity.clear();
            lastEventAt = Date.now();
          }
        } catch (err) {
          lastError = `syncWorkspaceUsers(${ident.id}): ${err.message}`;
          logSidecar('WARN', lastError);
        }
      }

      const currentMemberships = db.listIdentityChannels(ident.id);
      const awaitingChannel =
        ident.kind === 'bot'
          ? !currentMemberships.some((c) => c.kind !== 'im')
          : currentMemberships.length === 0;
      const syncIntervalMs = awaitingChannel ? 6000 : 30000;
      const prevChSync = lastChannelSyncByIdentity.get(ident.id) || 0;
      if (now - prevChSync >= syncIntervalMs) {
        try {
          await syncIdentityChannels(db, ident);
          lastChannelSyncByIdentity.set(ident.id, now);
        } catch (err) {
          lastError = `syncIdentityChannels(${ident.id}): ${err.message}`;
          logSidecar('WARN', lastError);
        }
      }
    }

    const identityById = new Map(usableIdentities.map((i) => [i.id, i]));
    const liveLeases = new Map();
    for (const ident of usableIdentities) {
      const lease = db.getIdentityLease(ident.id, { ttlMs: 15000, nowMs: now });
      liveLeases.set(
        ident.id,
        lease?.active ? lease.active_channel_id : db.getLastIdentityView(ident.id)?.channelId || null
      );
    }

    const allMemberships = db.listAllIdentityChannelMemberships();
    const channelGroups = new Map();
    for (const m of allMemberships) {
      const ident = identityById.get(m.identity_id);
      if (!ident) continue;
      if (m.channel_name === 'DM: Slackbot') continue;
      const key = `${m.team_id || ident.teamId || ''}:${m.channel_id}`;
      let group = channelGroups.get(key);
      if (!group) {
        group = {
          channelId: m.channel_id,
          channelLastTs: m.channel_last_ts || '0',
          fast: false,
          members: [],
        };
        channelGroups.set(key, group);
      }
      group.members.push({ identity: ident, membership: m });
      if (!m.muted) {
        const isViewing = liveLeases.get(ident.id) === m.channel_id;
        if (ident.listenScope === 'all_joined' || m.watched || isViewing) {
          group.fast = true;
        }
      }
    }

    const fastGroups = [];
    const bgGroups = [];
    for (const grp of channelGroups.values()) {
      if (grp.fast) fastGroups.push(grp);
      else bgGroups.push(grp);
    }

    roundRobinTick += 1;

    async function syncGroupWithRotation(grp, opts) {
      const len = grp.members.length;
      const startIdx = roundRobinTick % len;
      for (let offset = 0; offset < len; offset += 1) {
        const member = grp.members[(startIdx + offset) % len];
        try {
          const res = await syncIdentityChannelHistory(db, cfg, member.identity, grp.channelId, opts);
          if (res.inserted > 0) {
            lastEventAt = Date.now();
          }
          lastError = '';
          return;
        } catch (err) {
          if (err?.slackError === 'not_in_channel' || err?.slackError === 'channel_not_found') {
            lastChannelSyncByIdentity.delete(member.identity.id);
            continue;
          }
          lastError = `history poll (${grp.channelId}): ${err.message}`;
          logSidecar('WARN', lastError);
          return;
        }
      }
    }

    for (const grp of fastGroups) {
      if (stopped) break;
      await syncGroupWithRotation(grp, {
        limit: 25,
        oldest: null,
        syncUpdatedThreads: true,
        maxThreadsToSync: 5,
        retries: 0,
        timeoutMs: 8000,
      });
    }

    if (now - lastBgPollAt >= 20000 && bgGroups.length > 0) {
      lastBgPollAt = now;
      for (const grp of bgGroups.slice(0, 5)) {
        if (stopped) break;
        const oldest = grp.channelLastTs && grp.channelLastTs !== '0' ? grp.channelLastTs : undefined;
        await syncGroupWithRotation(grp, {
          limit: oldest ? 20 : 25,
          oldest,
          syncUpdatedThreads: false,
          retries: 0,
          timeoutMs: 8000,
        });
      }
    }

    const latestCfg = loadConfig();
    const { enqueued } = evaluateAndEnqueueIdentityInbox(db, latestCfg, { nowMs: Date.now() });
    const { dispatched } = await dispatchOfflineInboxItems(db, latestCfg, { nowMs: Date.now() });
    if (enqueued > 0 || dispatched > 0) {
      lastEventAt = Date.now();
    }

    writeHeartbeat('running');
  }

  const heartbeatTimer = setInterval(() => {
    if (!stopped) writeHeartbeat(currentStatus);
  }, 5000);

  const shutdown = (signal) => {
    if (stopped) return;
    stopped = true;
    logSidecar('INFO', `Received ${signal}, shutting down`);
    clearInterval(heartbeatTimer);
    try {
      writeHeartbeat('stopped');
      closeDb();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  while (!stopped) {
    await pollTick();
    const waitSec = Math.max(3, Math.min(60, cfg.pollIntervalSec || 3));
    await sleep(waitSec * 1000);
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runRealtimeSidecar().catch((err) => {
    logSidecar('ERROR', 'Fatal sidecar error', err?.stack || err?.message);
    process.exit(1);
  });
}
