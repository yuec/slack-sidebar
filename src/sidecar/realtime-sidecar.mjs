import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../shared/config.mjs';
import { closeDb, getDb } from '../shared/db.mjs';
import { ensureDemoData } from '../shared/demo-seed.mjs';
import {
  authTest,
  handleSocketMessageEvent,
  handleSocketUserChangeEvent,
  openSocketConnection,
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
  { botUserId = '', selfIdentity = null, selfUserId = '', isAppMention = false, execFn = execFileAsync } = {}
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
    botUserId,
    selfIdentity: effectiveSelf,
    isAppMention,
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
  let socketConnected = false;
  let userPollerActive = false;
  let botUserId = '';
  let selfUserId = '';
  let selfIdentity = db.getKv('self_identity', null);
  let lastIdentityRefreshAt = 0;
  let lastEventAt = 0;
  let lastSocketEventAt = 0;
  let lastFastFallbackPollAt = 0;
  let lastError = '';
  let currentWs = null;
  let socketRunning = false;

  function writeHeartbeat(status = 'running') {
    db.setKv('sidecar_heartbeat', {
      pid: process.pid,
      status,
      mode: cfg.demoMode ? 'demo' : 'live',
      socketConnected,
      socketIdentityMode: socketConnected
        ? cfg.userToken
          ? 'user'
          : cfg.botToken
            ? 'bot'
            : 'none'
        : 'none',
      userPollerActive,
      botUserId,
      selfUserId,
      selfName: selfIdentity?.displayName || selfIdentity?.name || '',
      lastEventAt,
      lastSocketEventAt,
      lastError,
      updatedAt: Date.now(),
    });
  }

  if (cfg.demoMode) {
    ensureDemoData(db);
  }
  writeHeartbeat('starting');

  async function refreshIdentities({ force = false } = {}) {
    if (cfg.demoMode) return;
    const now = Date.now();
    const hasConfiguredIds = (!cfg.botToken || Boolean(botUserId)) && (!cfg.userToken || Boolean(selfUserId));
    if (!force && hasConfiguredIds && now - lastIdentityRefreshAt < 10 * 60 * 1000) {
      return;
    }
    if (cfg.botToken && (!botUserId || force)) {
      try {
        const res = await authTest(cfg.botToken);
        botUserId = res?.user_id || '';
      } catch (err) {
        lastError = `bot auth.test failed: ${err.message}`;
      }
    }
    if (cfg.userToken) {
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
      } catch (err) {
        lastError = `user auth.test failed: ${err.message}`;
      }
    }
    lastIdentityRefreshAt = now;
  }

  async function startSocketLoop() {
    if (socketRunning) return;
    socketRunning = true;
    let backoffMs = 2000;

    try {
      while (!stopped) {
        cfg = loadConfig();
        if (cfg.demoMode || !cfg.appToken || (!cfg.userToken && !cfg.botToken)) {
          socketConnected = false;
          await sleep(2000);
          continue;
        }

        await refreshIdentities({ force: !selfUserId && !botUserId });
        try {
          const wssUrl = await openSocketConnection(cfg.appToken);
          await new Promise((resolve) => {
            if (stopped) return resolve();
            const ws = new WebSocket(wssUrl);
            currentWs = ws;
            let settled = false;

            const finish = () => {
              if (settled) return;
              settled = true;
              socketConnected = false;
              if (currentWs === ws) currentWs = null;
              resolve();
            };

            ws.addEventListener('open', () => {
              socketConnected = true;
              lastError = '';
              backoffMs = 2000;
              writeHeartbeat('running');
              logSidecar('INFO', 'Slack Socket Mode connected');
            });

            ws.addEventListener('message', async (evt) => {
              let frame;
              try {
                frame = JSON.parse(String(evt.data));
              } catch {
                return;
              }

              if (frame.envelope_id && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
              }

              if (frame.type === 'disconnect') {
                logSidecar('INFO', 'Slack requested Socket Mode reconnect');
                ws.close();
                return;
              }

              if (frame.type === 'events_api') {
                const ev = frame.payload?.event;
                if (ev && ev.type === 'user_change' && ev.user) {
                  try {
                    lastSocketEventAt = Date.now();
                    const uRes = handleSocketUserChangeEvent(db, ev.user);
                    if (uRes?.selfUpdated || uRes?.renamed) {
                      selfIdentity = db.getKv('self_identity', selfIdentity);
                      lastChannelSyncAt = 0;
                      lastEventAt = Date.now();
                      writeHeartbeat('running');
                    }
                  } catch (err) {
                    lastError = `socket user_change handling: ${err.message}`;
                    logSidecar('WARN', lastError);
                  }
                } else if (ev && (ev.type === 'message' || ev.type === 'app_mention')) {
                  try {
                    lastSocketEventAt = Date.now();
                    const res = await handleSocketMessageEvent(db, cfg, ev, { botUserId, selfUserId });
                    if (res?.isNewChannel) {
                      lastChannelSyncAt = 0;
                    }
                    if (res?.inserted) {
                      lastEventAt = Date.now();
                      writeHeartbeat('running');
                      if (!res.isFromOwnBot && !res.isFromSelf) {
                        await maybeWakeAgent(db, cfg, res.msg, {
                          botUserId,
                          selfIdentity,
                          isAppMention: ev.type === 'app_mention',
                        });
                      }
                    }
                  } catch (err) {
                    lastError = `socket event handling: ${err.message}`;
                    logSidecar('WARN', lastError);
                  }
                }
              }
            });

            ws.addEventListener('error', (err) => {
              lastError = `Socket error: ${err?.message || 'connection error'}`;
              finish();
            });

            ws.addEventListener('close', () => {
              finish();
            });
          });
        } catch (err) {
          socketConnected = false;
          lastError = `Socket Mode connect failed: ${err.message}`;
          logSidecar('WARN', lastError);
        }

        if (!stopped) {
          await sleep(backoffMs);
          backoffMs = Math.min(60000, backoffMs * 2);
        }
      }
    } finally {
      socketRunning = false;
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
          botUserId: 'UBOT_DEMO',
          selfIdentity: { userId: 'UDEMO_SELF', name: 'you', displayName: 'You (Demo)' },
          isAppMention: Boolean(pendingDemo.isAppMention),
        });
      }
      writeHeartbeat('running');
      return;
    }

    if (!cfg.userToken && !cfg.botToken) {
      userPollerActive = false;
      writeHeartbeat('idle_no_token');
      return;
    }

    await refreshIdentities({ force: lastIdentityRefreshAt === 0 });
    userPollerActive = Boolean(cfg.userToken);

    const now = Date.now();
    if (now - lastUserSyncAt >= 30000) {
      try {
        const userSyncRes = await syncWorkspaceUsers(db, cfg);
        lastUserSyncAt = now;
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

    if (cfg.userToken || !socketConnected) {
      const fastIntervalMs =
        socketConnected && cfg.userToken
          ? Math.max(45, cfg.pollIntervalSec || 5) * 1000
          : 0;
      const bgIntervalMs = socketConnected && cfg.userToken ? 90000 : 20000;

      // 1. Fast set: active side-panel channels (low-freq safety-net when Socket connected; every tick when disconnected)
      const fastSet = new Set(db.listActivePaneChannelIds(30000));
      const fallbackActive = db.getActiveView()?.channelId;
      if (fallbackActive) fastSet.add(fallbackActive);

      if (now - lastFastFallbackPollAt >= fastIntervalMs) {
        lastFastFallbackPollAt = now;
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
                  await maybeWakeAgent(db, cfg, newlyInserted, { botUserId, selfIdentity });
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
      }

      // 2. Background set: watched + top recent channels
      if (now - lastBgPollAt >= bgIntervalMs) {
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
                  await maybeWakeAgent(db, cfg, newlyInserted, { botUserId, selfIdentity });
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
    }

    writeHeartbeat('running');
  }

  const heartbeatTimer = setInterval(() => {
    if (!stopped) writeHeartbeat('running');
  }, 5000);

  startSocketLoop().catch((err) => {
    logSidecar('ERROR', 'Socket loop crashed', err?.stack || err?.message);
  });

  const shutdown = (signal) => {
    if (stopped) return;
    stopped = true;
    logSidecar('INFO', `Received ${signal}, shutting down`);
    clearInterval(heartbeatTimer);
    try {
      if (currentWs && currentWs.readyState === WebSocket.OPEN) {
        currentWs.close();
      }
    } catch {
      // ignore
    }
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
    const waitSec = cfg.demoMode ? 2 : Math.max(3, Math.min(60, cfg.pollIntervalSec || 5));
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
