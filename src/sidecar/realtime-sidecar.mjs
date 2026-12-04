import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../shared/config.mjs';
import { closeDb, getDb } from '../shared/db.mjs';
import { ensureDemoData } from '../shared/demo-seed.mjs';
import { ensureFreshUserToken } from '../shared/oauth.mjs';
import {
  authTest,
  resolveUserInfo,
  syncChannelHistory,
  syncChannels,
  syncWorkspaceUsers,
} from '../shared/slack-api.mjs';
import { buildWakeupPrompt, evaluateWakeupMatch } from '../shared/wakeup-matcher.mjs';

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
  const bin = process.env.SLACK_SIDEBAR_AGENTAPI_BIN || 'agentapi';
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

export async function runRealtimeSidecar() {
  const db = getDb();
  let cfg = loadConfig();
  const startupSec = Math.floor(Date.now() / 1000);
  const startupSlackTs = `${startupSec}.000000`;

  let stopped = false;
  let userPollerActive = false;
  let selfUserId = '';
  let selfIdentity = db.getKv('self_identity', null);
  let lastIdentityRefreshAt = 0;
  let lastEventAt = 0;
  let lastError = '';

  function writeHeartbeat(status = 'running') {
    db.setKv('sidecar_heartbeat', {
      pid: process.pid,
      status,
      mode: cfg.demoMode ? 'demo' : 'live',
      userPollerActive,
      selfUserId,
      selfName: selfIdentity?.displayName || selfIdentity?.name || '',
      tokenExpiresAt: cfg.tokenExpiresAt || 0,
      authNotice: db.getKv('auth_notice', null),
      lastEventAt,
      lastError,
      updatedAt: Date.now(),
    });
  }

  if (cfg.demoMode) {
    ensureDemoData(db);
  }
  writeHeartbeat('starting');

  async function refreshIdentities({ force = false } = {}) {
    if (cfg.demoMode || !cfg.userToken) return;
    const now = Date.now();
    if (!force && selfUserId && now - lastIdentityRefreshAt < 10 * 60 * 1000) {
      return;
    }
    try {
      const res = await authTest(cfg.userToken);
      selfUserId = res?.user_id || '';
      if (selfUserId) {
        const info = await resolveUserInfo(db, cfg.userToken, selfUserId, { forceRefresh: true });
        selfIdentity = {
          userId: selfUserId,
          name: info.name || res?.user || '',
          displayName: info.display_name || info.name || '',
          realName: info.real_name || '',
        };
        db.setKv('self_identity', selfIdentity);
      }
      lastIdentityRefreshAt = now;
    } catch (err) {
      lastError = `user auth.test failed: ${err.message}`;
    }
  }

  let lastChannelSyncAt = 0;
  let lastUserSyncAt = 0;
  let didReconcileStartup = false;
  let lastBgPollAt = 0;

  async function pollTick() {
    cfg = loadConfig();

    if (cfg.demoMode) {
      userPollerActive = false;
      ensureDemoData(db);
      const pendingDemo = db.getKv('demo_pending_wakeup', null);
      if (pendingDemo && pendingDemo.ts && !pendingDemo.consumed) {
        db.setKv('demo_pending_wakeup', { ...pendingDemo, consumed: true });
        await maybeWakeAgent(db, cfg, pendingDemo.msg, {
          selfIdentity: { userId: 'UDEMO_SELF', name: 'you', displayName: 'You (Demo)' },
        });
      }
      writeHeartbeat('running');
      return;
    }

    if (!cfg.userToken) {
      userPollerActive = false;
      writeHeartbeat('idle_no_token');
      return;
    }

    try {
      cfg = await ensureFreshUserToken(db);
    } catch (err) {
      lastError = `token refresh failed: ${err.message}`;
      logSidecar('WARN', lastError);
      userPollerActive = false;
      writeHeartbeat('auth_error');
      return;
    }

    await refreshIdentities({ force: lastIdentityRefreshAt === 0 || !selfUserId });
    userPollerActive = Boolean(cfg.userToken);

    const now = Date.now();
    if (now - lastUserSyncAt >= 30000) {
      try {
        const userSyncRes = await syncWorkspaceUsers(db, cfg);
        lastUserSyncAt = now;
        cfg = loadConfig();
        selfIdentity = db.getKv('self_identity', selfIdentity);
        if (!didReconcileStartup) {
          db.reconcileAllCachedUserNames();
          didReconcileStartup = true;
        }
        if (userSyncRes.changed.length > 0) {
          lastChannelSyncAt = 0;
          lastEventAt = now;
        }
      } catch (err) {
        lastError = `syncWorkspaceUsers failed: ${err.message}`;
        logSidecar('WARN', lastError);
      }
    }

    if (now - lastChannelSyncAt > 60000) {
      try {
        await syncChannels(db, cfg);
        lastChannelSyncAt = now;
      } catch (err) {
        lastError = `syncChannels failed: ${err.message}`;
        logSidecar('WARN', lastError);
      }
    }

    // 1. Active side-panel channels every tick (default 3s)
    const fastSet = new Set(db.listActivePaneChannelIds(30000));
    const fallbackActive = db.getActiveView()?.channelId;
    if (fallbackActive) fastSet.add(fallbackActive);

    for (const cid of fastSet) {
      if (stopped) break;
      const ch = db.getChannel(cid);
      if (!ch || ch.name === 'DM: Slackbot') continue;
      try {
        const res = await syncChannelHistory(db, cfg, cid, {
          limit: 20,
          oldest: null,
          incrementUnread: false,
          syncUpdatedThreads: true,
          maxThreadsToSync: 2,
        });
        if (res.inserted > 0) {
          lastEventAt = Date.now();
          for (const newlyInserted of res.newlyInserted || []) {
            if (newlyInserted.ts > startupSlackTs) {
              await maybeWakeAgent(db, cfg, newlyInserted, { selfIdentity });
            }
          }
        }
        lastError = '';
      } catch (err) {
        if (err?.slackError !== 'channel_not_found') {
          lastError = `history poll (${cid}): ${err.message}`;
          logSidecar('WARN', lastError);
        }
      }
    }

    // 2. Background set: watched + top recent channels every 20s
    if (now - lastBgPollAt >= 20000) {
      lastBgPollAt = now;
      const channels = db.listChannels();
      const bgIds = new Set();
      for (const ch of channels) {
        if (ch.watched && !fastSet.has(ch.id)) bgIds.add(ch.id);
      }
      for (const ch of channels.slice(0, 6)) {
        if (bgIds.size >= 5) break;
        if (!fastSet.has(ch.id) && ch.name !== 'DM: Slackbot') bgIds.add(ch.id);
      }

      for (const cid of bgIds) {
        if (stopped) break;
        const ch = db.getChannel(cid);
        if (!ch || ch.name === 'DM: Slackbot') continue;
        try {
          const oldest = ch.last_ts && ch.last_ts !== '0' ? ch.last_ts : undefined;
          const res = await syncChannelHistory(db, cfg, cid, {
            limit: oldest ? 20 : 25,
            oldest,
            incrementUnread: Boolean(oldest),
            syncUpdatedThreads: false,
          });
          if (res.inserted > 0) {
            lastEventAt = Date.now();
            for (const newlyInserted of res.newlyInserted || []) {
              if (newlyInserted.ts > startupSlackTs) {
                await maybeWakeAgent(db, cfg, newlyInserted, { selfIdentity });
              }
            }
          }
        } catch (err) {
          if (err?.slackError !== 'channel_not_found') {
            lastError = `bg poll (${cid}): ${err.message}`;
            logSidecar('WARN', lastError);
          }
        }
      }
    }

    writeHeartbeat('running');
  }

  const heartbeatTimer = setInterval(() => {
    if (!stopped) writeHeartbeat('running');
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
    const waitSec = cfg.demoMode ? 2 : Math.max(3, Math.min(60, cfg.pollIntervalSec || 3));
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
