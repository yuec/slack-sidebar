import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClaudeDesktopPollingGuard } from '../hosts/claude-desktop.mjs';
import { createCodexPollingGuard } from '../hosts/codex-lifecycle.mjs';
import {
  dispatchToHostTarget,
  getHostAdapter,
  normalizeIdentityTarget,
  resolveAllHostBinaries,
  resolveHostBinaryForId,
} from '../hosts/index.mjs';
import { getIdentityById, loadConfig, upsertIdentityConfig } from '../shared/config.mjs';
import { getJoinedChannel, listJoinedChannels, supportsConversation } from '../shared/conversations.mjs';
import { closeDb, getDb } from '../shared/db.mjs';
import { ensureFreshConfigToken, ensureFreshIdentityToken } from '../shared/oauth.mjs';
import {
  getActiveHostId,
  getAgentApiResolution,
  getDaemonLockPath,
  getDataDir,
} from '../shared/paths.mjs';
import {
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityWorkspaceUsers,
  verifyIdentityToken,
} from '../shared/slack-api.mjs';
import {
  buildIdentityWakeupPrompt,
  evaluateIdentityWakeupMatch,
  isMessageFromIdentity,
} from '../shared/wakeup-matcher.mjs';

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function inspectSidecarLock(
  lockPath = getDaemonLockPath({ ensure: false }),
  { isPidAlive = isProcessAlive } = {}
) {
  const resolved = path.resolve(lockPath);
  if (!fs.existsSync(resolved)) {
    return {
      locked: false,
      alive: false,
      stale: false,
      pid: 0,
      source: '',
      hostId: '',
      dataDir: '',
      startedAt: 0,
      lockPath: resolved,
    };
  }
  let parsed = null;
  try {
    const raw = fs.readFileSync(resolved, 'utf8').trim();
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const pid = Number(parsed?.pid || 0);
  const alive = isPidAlive(pid);
  return {
    locked: true,
    alive,
    stale: !alive,
    pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
    source: typeof parsed?.source === 'string' ? parsed.source : '',
    hostId: typeof parsed?.hostId === 'string' ? parsed.hostId : '',
    dataDir: typeof parsed?.dataDir === 'string' ? parsed.dataDir : '',
    startedAt: Number(parsed?.startedAt || 0),
    lockPath: resolved,
  };
}

export function acquireSidecarLock({
  source = 'sidecar',
  hostId = getActiveHostId(),
  lockPath = undefined,
  dataDir = undefined,
} = {}) {
  const resolvedHost = getActiveHostId({ hostId });
  const resolved = path.resolve(
    lockPath || getDaemonLockPath({ ensure: true, hostId: resolvedHost })
  );
  const cleanDataDir = String(
    dataDir !== undefined ? dataDir : getDataDir({ hostId: resolvedHost })
  ).trim();
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const payload = JSON.stringify({
      pid: process.pid,
      source: String(source || 'sidecar'),
      hostId: resolvedHost,
      dataDir: cleanDataDir,
      startedAt: Date.now(),
    });
    const tmpPath = `${resolved}.claim.${process.pid}.${Date.now()}.${attempt}`;
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.linkSync(tmpPath, resolved);
      return {
        acquired: true,
        lockPath: resolved,
        pid: process.pid,
        source: String(source || 'sidecar'),
        hostId: resolvedHost,
        dataDir: cleanDataDir,
        holder: null,
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      const holder = inspectSidecarLock(resolved);
      if (holder.alive && holder.pid !== process.pid) {
        return {
          acquired: false,
          lockPath: resolved,
          pid: 0,
          source: '',
          hostId: resolvedHost,
          dataDir: '',
          holder,
        };
      }
      if (holder.pid === process.pid) {
        return {
          acquired: true,
          lockPath: resolved,
          pid: process.pid,
          source: String(source || 'sidecar'),
          hostId: resolvedHost,
          dataDir: cleanDataDir,
          holder: null,
        };
      }
      // Stale lock (dead PID or malformed empty file older than safe window) -> remove & retry
      try {
        fs.unlinkSync(resolved);
      } catch {
        // another competitor may have unlinked it simultaneously
      }
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }

  const holder = inspectSidecarLock(resolved);
  return {
    acquired: false,
    lockPath: resolved,
    pid: 0,
    source: '',
    holder,
  };
}

export function releaseSidecarLock(lockHandle) {
  const lockPath = typeof lockHandle === 'string' ? lockHandle : lockHandle?.lockPath;
  if (!lockPath || !fs.existsSync(lockPath)) return false;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const parsed = raw ? JSON.parse(raw) : null;
    if (Number(parsed?.pid) !== process.pid) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function createDispatchCoordinator() {
  const inFlightByIdentity = new Map();
  const inFlightBySession = new Map();
  const activeRuns = new Map();

  return {
    isBusy(identityId, sessionKey = '') {
      if (identityId && inFlightByIdentity.has(identityId)) return true;
      if (sessionKey && inFlightBySession.has(sessionKey)) return true;
      return false;
    },
    begin(itemId, identityId, sessionKey = '', { abortController } = {}) {
      activeRuns.set(itemId, {
        itemId,
        identityId,
        sessionKey,
        abortController: abortController || new AbortController(),
        child: null,
      });
      if (identityId) inFlightByIdentity.set(identityId, itemId);
      if (sessionKey) inFlightBySession.set(sessionKey, itemId);
    },
    attachChild(itemId, child) {
      const run = activeRuns.get(itemId);
      if (run) run.child = child;
    },
    end(itemId, identityId, sessionKey = '') {
      activeRuns.delete(itemId);
      if (identityId && inFlightByIdentity.get(identityId) === itemId) {
        inFlightByIdentity.delete(identityId);
      }
      if (sessionKey && inFlightBySession.get(sessionKey) === itemId) {
        inFlightBySession.delete(sessionKey);
      }
    },
    activeItemIds() {
      return Array.from(activeRuns.keys());
    },
    activeCount() {
      return activeRuns.size;
    },
    abortAll() {
      for (const run of activeRuns.values()) {
        try {
          run.abortController?.abort();
        } catch {
          // ignore
        }
        try {
          run.child?.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    },
  };
}

function logSidecar(level, msg, extra = '') {
  const line = `[slack-sidecar ${new Date().toISOString()}] [${level}] ${msg}${extra ? ` ${extra}` : ''}`;
  process.stderr.write(`${line}\n`);
}

function sleepInterruptible(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    // A standalone worker must remain alive even with no identities or open sockets.
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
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
    const memberships = listJoinedChannels(db, identity);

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

// The queue belongs to Codex after acknowledgement. Only look for receipts,
// including after a worker restart. Never reclaim or resend a queued event.
export async function refreshQueuedReceipts(db, cfg, { signal, nowMs = Date.now() } = {}) {
  const items = db.listPendingInboxItems(null, { statuses: ['queued', 'started'], limit: 30 });
  for (const item of items) {
    if (signal?.aborted) return;
    const identity = getIdentityById(cfg, item.identity_id);
    const target = identity?.target;
    const adapter = target && getHostAdapter(target.adapter);
    if (!identity?.enabled || !target?.sessionId || target.sessionId !== item.target_conversation_id ||
        !adapter?.checkReceipt || nowMs - item.updated_at > (target.timeoutSec || adapter.defaultTimeoutSec) * 1000) {
      db.finishInboxItem(item.id, 'unconfirmed', { detail: '已提交到对话队列，未确认完成，不重复投递', nowMs });
      continue;
    }
    try {
      const { bin, found } = adapter.resolveBinary(target.bin);
      if (!found) continue;
      const result = await adapter.checkReceipt(bin, target.sessionId, item, signal);
      if (signal?.aborted) return;
      if (result && result.status !== item.status) {
        db.finishInboxItem(item.id, result.status, { detail: result.detail, nowMs });
      }
    } catch {
      // A temporary read error must not turn a queued message back into a send.
    }
  }
}

export async function dispatchOfflineInboxItems(
  db,
  cfg,
  {
    leaseTtlMs = 15000,
    nowMs = Date.now(),
    execFn = null,
    coordinator = null,
    awaitCompletion = true,
    claimHeartbeatMs = 15000,
    onCompleted = null,
  } = {}
) {
  db.reclaimStaleInboxClaims(45000, nowMs);
  const coord = coordinator || createDispatchCoordinator();

  const items = db.listPendingInboxItems(null, {
    statuses: ['pending', 'pending_pane'],
    limit: 30,
  });

  let dispatched = 0;
  let deferred = 0;
  const launchedPromises = [];

  for (const item of items) {
    const identity = getIdentityById(cfg, item.identity_id);

    if (!identity || !identity.enabled || !identity.wakeup?.enabled) {
      db.finishInboxItem(item.id, 'dismissed', {
        detail: '身份已移除或未启用唤醒',
        nowMs,
      });
      continue;
    }

    if (identity.kind === 'bot' && !getJoinedChannel(db, identity, item.channel_id)) {
      db.finishInboxItem(item.id, 'dismissed', { detail: 'Bot 仅接收已加入频道的通知', nowMs });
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

    const target = normalizeIdentityTarget(identity.target);
    const lease = db.getIdentityLease(identity.id, { ttlMs: leaseTtlMs, nowMs });
    // Codex can keep a hidden pane alive and reject unsolicited UI messages.
    // A bound Codex thread always has one delivery route, even with a live pane.
    if (lease?.active && !(target.adapter === 'codex' && target.sessionId)) {
      if (item.status === 'pending') {
        db.finishInboxItem(item.id, 'pending_pane', {
          deliveryMode: 'pane',
          detail: '等待当前在线侧栏认领',
          nowMs,
        });
      }
      continue;
    }

    const adapter = getHostAdapter(target.adapter);
    if (!adapter) {
      if (item.status !== 'pending_pane') {
        db.finishInboxItem(item.id, 'pending_pane', {
          detail: `未注册宿主适配器: ${target.adapter}`,
          nowMs,
        });
      }
      continue;
    }

    if (adapter.deliveryMode === 'pane') {
      if (item.status !== 'pending_pane') {
        db.finishInboxItem(item.id, 'pending_pane', {
          deliveryMode: 'pane',
          detail: '消息已同步，等待重新打开对应对话的侧栏',
          nowMs,
        });
      }
      continue;
    }

    if (!target.sessionId && (!target.autoCreateSession || !adapter.capabilities?.autoCreateSession)) {
      if (item.status !== 'pending_pane') {
        db.finishInboxItem(item.id, 'pending_pane', {
          detail: `侧栏离线且未绑定 ${adapter.label} Session ID，打开对应会话或配置 target 后将自动投递`,
          nowMs,
        });
      }
      continue;
    }

    const binInfo = execFn
      ? { found: true, bin: target.bin || adapter.id }
      : typeof adapter.resolveBinary === 'function'
        ? adapter.resolveBinary(target.bin)
        : { found: false, bin: target.bin || adapter.id };

    if (!binInfo.found) {
      if (item.status !== 'pending_pane') {
        db.finishInboxItem(item.id, 'pending_pane', {
          detail: `侧栏离线且未检测到 ${adapter.label} CLI (${binInfo.bin})，请检查安装或运行 slack-sidebar doctor`,
          nowMs,
        });
      }
      continue;
    }

    const sessionKey = target.sessionId ? `${adapter.id}:${target.sessionId}` : '';
    if (coord.isBusy(identity.id, sessionKey)) {
      deferred += 1;
      continue;
    }

    const claimed = db.tryClaimInboxItem(item.id, {
      deliveryMode: adapter.deliveryMode || adapter.id,
      targetConversationId: target.sessionId || '',
      allowedStatuses: ['pending', 'pending_pane'],
      nowMs,
    });
    if (!claimed) continue;

    const abortController = new AbortController();
    coord.begin(item.id, identity.id, sessionKey, { abortController });

    const runPromise = (async () => {
      const hbMs = Math.max(25, Number(claimHeartbeatMs) || 15000);
      const hb = setInterval(() => {
        try {
          db.touchInboxClaim(item.id, Date.now());
        } catch {
          // ignore if db closed
        }
      }, hbMs);
      hb.unref?.();

      try {
        const res = await dispatchToHostTarget(
          { ...identity, target },
          item,
          {
            execFn,
            signal: abortController.signal,
            onSpawn: (child) => coord.attachChild(item.id, child),
          }
        );

        const resolvedSessionId = res.sessionId || target.sessionId || '';
        if (resolvedSessionId && resolvedSessionId !== (target.sessionId || '')) {
          try {
            upsertIdentityConfig({
              id: identity.id,
              target: { sessionId: resolvedSessionId },
            });
          } catch (persistErr) {
            logSidecar(
              'WARN',
              `failed to persist sessionId (${identity.id}): ${persistErr.message}`
            );
          }
        }

        const status = res.status || 'sent';
        db.finishInboxItem(item.id, status, {
          deliveryMode: res.deliveryMode || adapter.deliveryMode || adapter.id,
          targetConversationId: resolvedSessionId,
          detail: res.detail || `dispatched via ${adapter.id}`,
          nowMs: Date.now(),
        });
        dispatched += 1;
        if (typeof onCompleted === 'function') {
          try {
            onCompleted({ itemId: item.id, status, sessionId: resolvedSessionId });
          } catch {
            // ignore
          }
        }
      } catch (err) {
        if (!err?.aborted) {
          const detail = String(err?.stderr || err?.message || err).trim();
          db.finishInboxItem(item.id, 'failed', {
            deliveryMode: adapter.deliveryMode || adapter.id,
            targetConversationId: target.sessionId || '',
            detail,
            nowMs: Date.now(),
          });
          logSidecar('WARN', `${adapter.id} dispatch failed (${identity.id})`, detail);
        }
      } finally {
        clearInterval(hb);
        coord.end(item.id, identity.id, sessionKey);
      }
    })();

    launchedPromises.push(runPromise);
  }

  if (awaitCompletion && launchedPromises.length > 0) {
    await Promise.allSettled(launchedPromises);
  }

  return { dispatched, deferred, launched: launchedPromises.length };
}

export function startRealtimePoller({
  source = 'sidecar',
  hostId = getActiveHostId(),
  db = null,
  closeDbOnStop = false,
} = {}) {
  const resolvedHost = getActiveHostId({ hostId });
  const activeDb = db || getDb();
  let cfg = loadConfig();

  let stopped = false;
  let currentStatus = 'starting';
  let userPollerActive = false;
  let lastEventAt = 0;
  let lastError = '';
  let didReconcileStartup = false;
  let lastFactoryRefreshAt = 0;
  let lastBgPollAt = 0;
  let lastReceiptCheck = 0;
  let checkingReceipts = false;
  let backgroundOffset = 0;
  let roundRobinTick = 0;
  let lockHandle = null;
  let heartbeatTimer = null;

  const stopController = new AbortController();
  const coordinator = createDispatchCoordinator();
  const lastUserSyncByTeam = new Map();
  const lastChannelSyncByIdentity = new Map();

  function writeHeartbeat(status = currentStatus) {
    currentStatus = status;
    const latestCfg = cfg || loadConfig();
    const activeIdentities = (latestCfg.identities || []).filter((i) => i.enabled && i.accessToken);
    const activeChannelIds = new Set();
    for (const identity of activeIdentities) {
      for (const channel of listJoinedChannels(activeDb, identity)) activeChannelIds.add(channel.id);
    }
    const scopedAdapters =
      resolvedHost === 'all'
        ? resolveAllHostBinaries()
        : [resolveHostBinaryForId(resolvedHost)].filter(Boolean);
    activeDb.setKv('sidecar_heartbeat', {
      pid: process.pid,
      ownerSource: source,
      pollMode: source,
      hostId: resolvedHost,
      dataDir: getDataDir({ hostId: resolvedHost }),
      lockPath: getDaemonLockPath({ ensure: false, hostId: resolvedHost }),
      status: currentStatus,
      mode: 'live',
      userPollerActive,
      identityCount: (latestCfg.identities || []).length,
      activeIdentityCount: activeIdentities.length,
      activeChannelCount: activeChannelIds.size,
      inFlightCount: coordinator.activeCount(),
      agentApi: getAgentApiResolution(),
      hostAdapters: scopedAdapters,
      lastEventAt,
      lastError,
      updatedAt: Date.now(),
    });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    stopController.abort();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try {
      const activeIds = coordinator.activeItemIds();
      coordinator.abortAll();
      if (activeIds.length > 0) {
        activeDb.releaseInboxClaims(activeIds);
      }
      if (lockHandle?.acquired) {
        writeHeartbeat('stopped');
        releaseSidecarLock(lockHandle);
      }
    } catch {
      // ignore cleanup errors on shutdown
    }
    if (closeDbOnStop) {
      try {
        if (db && typeof db.close === 'function') {
          db.close();
        } else {
          closeDb();
        }
      } catch {
        // ignore
      }
    }
  }

  async function pollTick() {
    if (stopped) return;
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
        await ensureFreshConfigToken(activeDb, { bufferMs: 30 * 60 * 1000 });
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
          activeIdent = (await ensureFreshIdentityToken(activeDb, ident.id)) || ident;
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
          const userSyncRes = await syncIdentityWorkspaceUsers(activeDb, ident);
          lastUserSyncByTeam.set(tKey, now);
          if (!didReconcileStartup) {
            activeDb.reconcileAllCachedUserNames();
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

      const awaitingChannel = listJoinedChannels(activeDb, ident).length === 0;
      const syncIntervalMs = awaitingChannel ? 6000 : 30000;
      const prevChSync = lastChannelSyncByIdentity.get(ident.id) || 0;
      if (now - prevChSync >= syncIntervalMs) {
        try {
          await syncIdentityChannels(activeDb, ident);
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
      const lease = activeDb.getIdentityLease(ident.id, { ttlMs: 15000, nowMs: now });
      liveLeases.set(
        ident.id,
        lease?.active
          ? lease.active_channel_id
          : activeDb.getLastIdentityView(ident.id)?.channelId || null
      );
    }

    const allMemberships = activeDb.listAllIdentityChannelMemberships();
    const channelGroups = new Map();
    for (const m of allMemberships) {
      const ident = identityById.get(m.identity_id);
      if (!ident || !supportsConversation(ident, m.channel_kind)) continue;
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
        if (stopped) return;
        const member = grp.members[(startIdx + offset) % len];
        try {
          const res = await syncIdentityChannelHistory(
            activeDb,
            cfg,
            member.identity,
            grp.channelId,
            opts
          );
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

    if (!stopped && now - lastBgPollAt >= 20000 && bgGroups.length > 0) {
      lastBgPollAt = now;
      const count = Math.min(bgGroups.length, 5);
      for (let i = 0; i < count; i++) {
        const grp = bgGroups[(backgroundOffset + i) % bgGroups.length];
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
      backgroundOffset = (backgroundOffset + count) % bgGroups.length;
    }

    if (stopped) return;
    const latestCfg = loadConfig();
    if (!checkingReceipts && Date.now() - lastReceiptCheck >= 10000) {
      checkingReceipts = true;
      lastReceiptCheck = Date.now();
      refreshQueuedReceipts(activeDb, latestCfg, { signal: stopController.signal })
        .catch((err) => logSidecar('WARN', 'Receipt check failed', err.message))
        .finally(() => { checkingReceipts = false; });
    }
    const { enqueued } = evaluateAndEnqueueIdentityInbox(activeDb, latestCfg, {
      nowMs: Date.now(),
    });
    const { dispatched, launched } = await dispatchOfflineInboxItems(activeDb, latestCfg, {
      nowMs: Date.now(),
      coordinator,
      awaitCompletion: false,
      onCompleted: () => {
        lastEventAt = Date.now();
      },
    });
    if (enqueued > 0 || dispatched > 0 || launched > 0) {
      lastEventAt = Date.now();
    }

    if (!stopped) {
      writeHeartbeat('running');
    }
  }

  const readyPromise = (async () => {
    lockHandle = acquireSidecarLock({ source, hostId: resolvedHost });
    // Multiple new threads can start at once. Only the winner needs to stay alive.
    if (source === 'managed' && !lockHandle.acquired) {
      stop();
      return;
    }
    let standbyLogged = false;
    while (!stopped && !lockHandle.acquired) {
      if (!standbyLogged) {
        standbyLogged = true;
        logSidecar(
          'INFO',
          `Another ${resolvedHost} poller is active (pid=${lockHandle.holder?.pid || 'unknown'}, source=${lockHandle.holder?.source || 'unknown'}); standby waiting`
        );
      }
      await sleepInterruptible(10000, stopController.signal);
      if (!stopped) {
        lockHandle = acquireSidecarLock({ source, hostId: resolvedHost });
      }
    }
    if (stopped) return;

    heartbeatTimer = setInterval(() => {
      if (!stopped) writeHeartbeat(currentStatus);
    }, 5000);
    heartbeatTimer.unref?.();

    writeHeartbeat('starting');

    while (!stopped) {
      await pollTick();
      if (stopped) break;
      const waitSec = Math.max(3, Math.min(60, cfg.pollIntervalSec || 3));
      await sleepInterruptible(waitSec * 1000, stopController.signal);
    }
  })().catch((err) => {
    if (!stopped) {
      logSidecar('ERROR', `Poller fatal error (${resolvedHost}/${source})`, err?.stack || err?.message);
    }
    throw err;
  });

  return {
    stop,
    isActive: () => Boolean(lockHandle?.acquired && !stopped),
    getCoordinator: () => coordinator,
    readyPromise,
  };
}

export async function runRealtimeSidecar({
  source = 'sidecar',
  hostId = getActiveHostId(),
  ownerPid = 0,
} = {}) {
  const enabled = source === 'managed' && hostId === 'codex' ? createCodexPollingGuard() :
    source === 'managed' && hostId === 'claude-desktop' ? createClaudeDesktopPollingGuard() : () => true;
  if (source === 'managed' && (ownerPid <= 1 || !isProcessAlive(ownerPid) || !enabled())) return;
  const poller = startRealtimePoller({ source, hostId, closeDbOnStop: true });

  const shutdown = (signal) => {
    logSidecar('INFO', `Received ${signal}, shutting down`);
    poller.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const ownerCheck = source === 'managed' && setInterval(() => {
    if (!isProcessAlive(ownerPid)) shutdown('desktop closed');
    if (!enabled()) shutdown('registration disabled');
  }, 3000);
  try {
    await poller.readyPromise;
  } finally {
    if (ownerCheck) clearInterval(ownerCheck);
  }
}

function parseFlagValue(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1]) {
      return String(argv[i + 1]).trim();
    }
    if (argv[i].startsWith(`${flag}=`)) {
      return String(argv[i].slice(flag.length + 1)).trim();
    }
  }
  return '';
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const cliArgs = process.argv.slice(2);
  const hostArg = parseFlagValue(cliArgs, '--host');
  if (hostArg) {
    process.env.SLACK_SIDEBAR_HOST = hostArg;
  }
  const sourceArg = parseFlagValue(cliArgs, '--source') || 'sidecar';
  const ownerPid = Number(parseFlagValue(cliArgs, '--owner-pid'));
  runRealtimeSidecar({ source: sourceArg, hostId: getActiveHostId(), ownerPid }).catch((err) => {
    logSidecar('ERROR', 'Fatal sidecar error', err?.stack || err?.message);
    process.exit(1);
  });
}
