#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  buildMergedUiToolMeta,
  getActivePollMode,
  getHostAdapter,
  getHostProfile,
  listHostAdapterIds,
  listHostAdapters,
  resolveAllHostBinaries,
} from '../hosts/index.mjs';
import {
  getIdentityById,
  getSafeIdentitySummary,
  loadConfig,
  upsertIdentityConfig,
} from '../shared/config.mjs';
import { closeDb, getDb, readKvStateReadOnly } from '../shared/db.mjs';
import { inboxKinds, listJoinedChannels } from '../shared/conversations.mjs';
import {
  getActiveHostId,
  getDaemonLockPath,
  getDaemonLogPath,
  getDaemonPidPath,
  getDataDirResolution,
  getPluginRoot,
  getRuntimeDirResolution,
  hasPersistedState,
} from '../shared/paths.mjs';
import { inspectSidecarLock, isProcessAlive } from '../sidecar/realtime-sidecar.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseBoolOption(raw, flagName) {
  if (raw === undefined) return undefined;
  const val = String(raw).trim().toLowerCase();
  if (val === 'true' || val === '1' || val === 'yes') return true;
  if (val === 'false' || val === '0' || val === 'no') return false;
  throw new Error(`Invalid boolean value for --${flagName}: "${raw}" (use true or false)`);
}

function readBinaryVersionSafe(bin) {
  if (!bin) return '';
  try {
    const out = execFileSync(bin, ['--version'], {
      timeout: 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || '';
  } catch {
    return '';
  }
}

function readHeartbeatReadOnly(dataDir) {
  const parsed = readKvStateReadOnly(
    path.join(dataDir, 'slack-cache.db'),
    'sidecar_heartbeat',
    null
  );
  return parsed && typeof parsed === 'object' ? parsed : null;
}

function readIdentityCountReadOnly(dataDir) {
  const cfgPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(cfgPath)) return 0;
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.identities) ? parsed.identities.length : 0;
  } catch {
    return 0;
  }
}

function resolveCliHostId(rawHost, { allowAll = false } = {}) {
  const clean = String(rawHost || '').trim().toLowerCase();
  if (!clean) return getActiveHostId();
  if (allowAll && clean === 'all') return 'all';
  const adapter = getHostAdapter(clean, { strict: true });
  if (!adapter) {
    throw new Error(
      `Unknown host "${rawHost}". Valid hosts: ${listHostAdapterIds().join(', ')}${allowAll ? ', all' : ''}`
    );
  }
  return adapter.id;
}

function inspectHostProfile(adapterId) {
  const dataInfo = getDataDirResolution({ hostId: adapterId });
  const runtimeInfo = getRuntimeDirResolution({ hostId: adapterId });
  const pollMode = getActivePollMode({ hostId: adapterId });
  const lock = inspectSidecarLock(getDaemonLockPath({ ensure: false, hostId: adapterId }));
  const heartbeat = readHeartbeatReadOnly(dataInfo.dir);
  const identCount = hasPersistedState(dataInfo.dir)
    ? readIdentityCountReadOnly(dataInfo.dir)
    : 0;

  return {
    hostId: adapterId,
    pollMode,
    dataDir: dataInfo.dir,
    dataDirSource: dataInfo.source,
    defaultDataDir: dataInfo.defaultDir,
    runtimeDir: runtimeInfo.dir,
    runtimeDirSource: runtimeInfo.source,
    identityCount: identCount,
    lastPanel: readKvStateReadOnly(path.join(dataInfo.dir, 'slack-cache.db'), 'panel_diagnostics'),
    lock,
    heartbeat,
  };
}

function printUsage() {
  console.log(
    [
      'slack-sidebar CLI',
      '',
      'Usage:',
      '  slack-sidebar doctor [--host <id|all>] [--json]',
      '  slack-sidebar adapters [--json]',
      '  slack-sidebar identity list [--host <id>] [--json]',
      '  slack-sidebar identity bind <identityId> [--host <id>] [--adapter <id>] [--session <id>] [--clear-session]',
      '      [--cwd <dir>] [--bin <path>] [--model <m>] [--timeout <sec>]',
      '      [--permission-mode <mode>] [--allowed-tools <csv>] [--sandbox <mode>]',
      '      [--approve-for-me true|false] [--trust true|false] [--skip-git-repo-check true|false]',
      '      [--auto-create-session true|false] [--json]',
      '  slack-sidebar identity unbind <identityId> [--host <id>] [--json]',
      '  slack-sidebar daemon <start|stop|status|logs> [--host <id>] [--lines <n>] [--force] [--json]',
    ].join('\n')
  );
}

function cmdDoctor(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: '' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const requestedHost = String(values.host || '').trim().toLowerCase();
  const hostIdsToInspect =
    !requestedHost || requestedHost === 'all'
      ? listHostAdapterIds()
      : [resolveCliHostId(requestedHost)];

  const profiles = hostIdsToInspect.map((id) => inspectHostProfile(id));
  const adapters = resolveAllHostBinaries().map((a) => ({
    ...a,
    version: a.found ? readBinaryVersionSafe(a.bin) : '',
  }));

  const payload = {
    nodeVersion: process.version,
    pluginRoot: getPluginRoot(),
    profiles,
    adapters,
  };

  if (values.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`Node: ${payload.nodeVersion}`);
  console.log(`Plugin root: ${payload.pluginRoot}`);
  console.log('Host profiles (isolated per client):');
  for (const p of profiles) {
    console.log(`  [${p.hostId}] pollMode=${p.pollMode}`);
    console.log(`    dataDir: ${p.dataDir} (source=${p.dataDirSource})`);
    console.log(`    runtimeDir: ${p.runtimeDir} (source=${p.runtimeDirSource})`);
    console.log(`    identities: ${p.identityCount}`);
    if (p.lastPanel) {
      const { version, pid, displayMode, scope } = p.lastPanel;
      console.log(`    last panel bootstrap: v${version} pid=${pid} mode=${displayMode} scope=${scope}`);
    } else {
      console.log('    last panel bootstrap: none');
    }
    console.log(
      `    lock: ${
        p.lock.alive
          ? `active (pid=${p.lock.pid}, source=${p.lock.source || 'unknown'})`
          : p.lock.stale
            ? `stale (pid=${p.lock.pid})`
            : 'unlocked'
      }`
    );
    if (p.heartbeat) {
      console.log(
        `    heartbeat: status=${p.heartbeat.status}, pid=${p.heartbeat.pid}, owner=${p.heartbeat.ownerSource || 'sidecar'}, inFlight=${p.heartbeat.inFlightCount || 0}`
      );
    } else {
      console.log('    heartbeat: none');
    }
  }
  console.log('Host binaries:');
  for (const a of adapters) {
    if (a.deliveryMode === 'pane') {
      console.log(`  - ${a.id} (${a.label}): panel delivery, no CLI required`);
      continue;
    }
    const verText = a.version ? ` [${a.version}]` : '';
    console.log(
      `  - ${a.id} (${a.label}): ${a.found ? `found (${a.source})` : 'missing'} -> ${a.bin}${verText}`
    );
  }
}

function cmdAdapters(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { json: { type: 'boolean', default: false } },
    allowPositionals: true,
  });

  const resolved = resolveAllHostBinaries();
  const uiMeta = buildMergedUiToolMeta('ui://slack-sidebar/app.html', 'Slack');
  const adapters = listHostAdapters().map((a) => {
    const binInfo = resolved.find((r) => r.id === a.id);
    return {
      ...binInfo,
      capabilities: a.capabilities || {},
      uiMetaFragment:
        typeof a.buildUiToolMeta === 'function'
          ? a.buildUiToolMeta('ui://slack-sidebar/app.html', 'Slack')
          : {},
    };
  });

  const payload = { adapters, mergedUiMeta: uiMeta };
  if (values.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  for (const a of adapters) {
    console.log(
      `- ${a.id} (${a.label}) | delivery=${a.deliveryMode} | timeout=${a.defaultTimeoutSec}s | bin=${a.deliveryMode === 'pane' ? 'n/a' : a.found ? a.bin : `missing (${a.bin})`}`
    );
    const caps = Object.entries(a.capabilities)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .join(', ');
    console.log(`  capabilities: ${caps || 'none'}`);
  }
  console.log(`Merged open_slack_sidebar _meta keys: ${Object.keys(uiMeta).join(', ')}`);
}

function cmdIdentity(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === 'list') {
    const { values } = parseArgs({
      args: rest,
      options: {
        host: { type: 'string', default: '' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    if (values.host) {
      process.env.SLACK_SIDEBAR_HOST = resolveCliHostId(values.host, { allowAll: true });
    }
    const db = getDb();
    let summaries = [];
    try {
      const cfg = loadConfig();
      summaries = (cfg.identities || []).map((identity) => {
        const channels = listJoinedChannels(db, identity);
        return getSafeIdentitySummary(identity, {
          channelCount: channels.length,
          unmutedChannelCount: channels.filter(c => !c.muted).length,
          pendingInboxCount: db.countPendingInbox(identity.id, inboxKinds(identity)),
        });
      });
    } finally {
      closeDb();
    }
    if (values.json) {
      console.log(JSON.stringify({ identities: summaries }, null, 2));
      return;
    }
    if (summaries.length === 0) {
      console.log('No configured identities.');
      return;
    }
    for (const s of summaries) {
      const t = s.target || {};
      console.log(
        `- ${s.id} [${s.kind}] @${s.name} | adapter=${t.adapter} | session=${t.sessionId || 'none'} | cwd=${t.cwd || '-'} | wakeup=${s.wakeup?.enabled ? 'on' : 'off'} | pending=${s.pendingInboxCount || 0}`
      );
    }
    return;
  }

  if (sub === 'bind') {
    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        host: { type: 'string', default: '' },
        adapter: { type: 'string' },
        session: { type: 'string' },
        'clear-session': { type: 'boolean', default: false },
        cwd: { type: 'string' },
        bin: { type: 'string' },
        model: { type: 'string' },
        timeout: { type: 'string' },
        'permission-mode': { type: 'string' },
        'allowed-tools': { type: 'string' },
        sandbox: { type: 'string' },
        'approve-for-me': { type: 'string' },
        trust: { type: 'string' },
        'skip-git-repo-check': { type: 'string' },
        'auto-create-session': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    if (values.host) {
      process.env.SLACK_SIDEBAR_HOST = resolveCliHostId(values.host, { allowAll: true });
    }

    const identityId = String(positionals[0] || '').trim().toLowerCase();
    if (!identityId) {
      throw new Error('Usage: slack-sidebar identity bind <identityId> [options]');
    }
    const cfg = loadConfig();
    if (!getIdentityById(cfg, identityId)) {
      throw new Error(`Identity "${identityId}" not found.`);
    }

    const targetPatch = {};
    if (values.adapter !== undefined) {
      const adapterObj = getHostAdapter(values.adapter, { strict: true });
      if (!adapterObj) {
        throw new Error(
          `Unknown adapter "${values.adapter}". Valid: ${listHostAdapterIds().join(', ')}`
        );
      }
      targetPatch.adapter = adapterObj.id;
    }
    if (values['clear-session']) {
      targetPatch.sessionId = '';
    } else if (values.session !== undefined) {
      targetPatch.sessionId = values.session;
    }
    if (values.cwd !== undefined) targetPatch.cwd = values.cwd;
    if (values.bin !== undefined) targetPatch.bin = values.bin;
    if (values.model !== undefined) targetPatch.model = values.model;
    if (values.timeout !== undefined) targetPatch.timeoutSec = Number(values.timeout);
    if (values['permission-mode'] !== undefined) {
      targetPatch.permissionMode = values['permission-mode'];
    }
    if (values['allowed-tools'] !== undefined) {
      targetPatch.allowedTools = values['allowed-tools'];
    }
    if (values.sandbox !== undefined) targetPatch.sandbox = values.sandbox;
    if (values['approve-for-me'] !== undefined) {
      targetPatch.approveForMe = parseBoolOption(values['approve-for-me'], 'approve-for-me');
    }
    if (values.trust !== undefined) {
      targetPatch.trust = parseBoolOption(values.trust, 'trust');
    }
    if (values['skip-git-repo-check'] !== undefined) {
      targetPatch.skipGitRepoCheck = parseBoolOption(
        values['skip-git-repo-check'],
        'skip-git-repo-check'
      );
    }
    if (values['auto-create-session'] !== undefined) {
      targetPatch.autoCreateSession = parseBoolOption(
        values['auto-create-session'],
        'auto-create-session'
      );
    }
    const { identity } = upsertIdentityConfig({
      id: identityId,
      target: values['clear-session'] ? { ...targetPatch, sessionId: '' } : targetPatch,
    });
    const safe = getSafeIdentitySummary(identity);
    if (values.json) {
      console.log(JSON.stringify({ identity: safe }, null, 2));
      return;
    }
    console.log(
      `Updated ${safe.id} (@${safe.name}): adapter=${safe.target.adapter}, session=${safe.target.sessionId || 'auto/none'}, cwd=${safe.target.cwd || '-'}`
    );
    return;
  }

  if (sub === 'unbind') {
    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        host: { type: 'string', default: '' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    if (values.host) {
      process.env.SLACK_SIDEBAR_HOST = resolveCliHostId(values.host, { allowAll: true });
    }
    const identityId = String(positionals[0] || '').trim().toLowerCase();
    if (!identityId) {
      throw new Error('Usage: slack-sidebar identity unbind <identityId>');
    }
    const cfg = loadConfig();
    if (!getIdentityById(cfg, identityId)) {
      throw new Error(`Identity "${identityId}" not found.`);
    }
    const { identity } = upsertIdentityConfig({ id: identityId, target: { sessionId: '' } });
    const safe = getSafeIdentitySummary(identity);
    if (values.json) {
      console.log(JSON.stringify({ identity: safe }, null, 2));
      return;
    }
    console.log(`Cleared bound session for ${safe.id} (@${safe.name}).`);
    return;
  }

  throw new Error(`Unknown identity subcommand "${sub}"`);
}

async function cmdDaemon(argv) {
  const sub = argv[0] || 'status';
  const rest = argv.slice(1);
  const { values } = parseArgs({
    args: rest,
    options: {
      host: { type: 'string', default: '' },
      force: { type: 'boolean', default: false },
      lines: { type: 'string', default: '50' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const hostId = values.host
    ? resolveCliHostId(values.host, { allowAll: true })
    : getActiveHostId();

  if (sub === 'status') {
    const dataInfo = getDataDirResolution({ hostId });
    const lock = inspectSidecarLock(getDaemonLockPath({ ensure: false, hostId }));
    const pidPath = getDaemonPidPath({ ensure: false, hostId });
    let pidFilePid = 0;
    try {
      if (fs.existsSync(pidPath)) {
        pidFilePid = Number(fs.readFileSync(pidPath, 'utf8').trim() || 0);
      }
    } catch {
      pidFilePid = 0;
    }
    const heartbeat = readHeartbeatReadOnly(dataInfo.dir);
    const payload = {
      hostId,
      pollMode: getActivePollMode({ hostId }),
      lock,
      pidFilePid,
      heartbeat,
      dataDir: dataInfo.dir,
      logPath: getDaemonLogPath({ ensure: false, hostId }),
    };
    if (values.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`Host: ${hostId} (defaultPollMode=${payload.pollMode})`);
    console.log(
      `Lock: ${
        lock.alive
          ? `active (pid=${lock.pid}, source=${lock.source || 'unknown'}${lock.dataDir ? `, dataDir=${lock.dataDir}` : ''})`
          : 'idle'
      } (${lock.lockPath})`
    );
    if (heartbeat) {
      console.log(
        `Heartbeat: status=${heartbeat.status}, pid=${heartbeat.pid}, owner=${heartbeat.ownerSource || 'sidecar'}, inFlight=${heartbeat.inFlightCount || 0}`
      );
    } else {
      console.log('Heartbeat: none');
    }
    console.log(`Log: ${payload.logPath}`);
    return;
  }

  if (sub === 'start') {
    // A host whose MCP server runs the poller itself needs no daemon while it runs.
    if (['embedded', 'managed'].includes(getHostProfile(hostId).pollMode)) {
      console.log(
        `Note: ${hostId} starts polling automatically. Use a daemon to keep polling after closing the desktop app.`
      );
    }
    const holder = inspectSidecarLock(getDaemonLockPath({ ensure: false, hostId }));
    if (holder.alive) {
      console.log(
        `Poller already running for ${hostId} (pid=${holder.pid}, source=${holder.source || 'unknown'}${holder.dataDir ? `, dataDir=${holder.dataDir}` : ''}, lock=${holder.lockPath}).`
      );
      return;
    }
    const logPath = getDaemonLogPath({ hostId });
    const logFd = fs.openSync(logPath, 'a', 0o600);
    const sidecarScript = path.join(getPluginRoot(), 'src', 'sidecar', 'realtime-sidecar.mjs');
    const child = spawn(
      process.execPath,
      [sidecarScript, '--host', hostId, '--source', 'daemon'],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          SLACK_SIDEBAR_HOST: hostId,
          SLACK_SIDEBAR_POLL_MODE: 'external',
        },
      }
    );
    child.unref();
    fs.closeSync(logFd);

    let confirmed = false;
    for (let i = 0; i < 15; i += 1) {
      await sleep(100);
      const cur = inspectSidecarLock(getDaemonLockPath({ ensure: false, hostId }));
      if (cur.alive && cur.pid === child.pid) {
        confirmed = true;
        break;
      }
      if (!isProcessAlive(child.pid)) {
        break;
      }
    }

    if (!isProcessAlive(child.pid)) {
      throw new Error(`Daemon exited unexpectedly. Check log: ${logPath}`);
    }
    fs.writeFileSync(getDaemonPidPath({ hostId }), `${child.pid}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    const latestLock = inspectSidecarLock(getDaemonLockPath({ ensure: false, hostId }));
    console.log(
      confirmed
        ? `Started sidecar daemon for ${hostId} (pid=${child.pid}, log=${logPath}).`
        : latestLock.alive
          ? `Sidecar started in standby for ${hostId} behind pid=${latestLock.pid} (${latestLock.source || 'unknown'}).`
          : `Spawned sidecar daemon for ${hostId} (pid=${child.pid}, log=${logPath}).`
    );
    return;
  }

  if (sub === 'stop') {
    const lock = inspectSidecarLock(getDaemonLockPath({ ensure: false, hostId }));
    const pidPath = getDaemonPidPath({ ensure: false, hostId });
    let pidFilePid = 0;
    try {
      if (fs.existsSync(pidPath)) {
        pidFilePid = Number(fs.readFileSync(pidPath, 'utf8').trim() || 0);
      }
    } catch {
      pidFilePid = 0;
    }

    const targetPid = lock.alive ? lock.pid : isProcessAlive(pidFilePid) ? pidFilePid : 0;
    if (!targetPid) {
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
      console.log(`Sidecar daemon for ${hostId} is not running.`);
      return;
    }

    if (lock.alive && lock.source && lock.source !== 'daemon' && !values.force) {
      console.error(
        `Refusing to stop ${hostId} poller owned by "${lock.source}" (pid=${lock.pid}). Pass --force to override.`
      );
      process.exitCode = 1;
      return;
    }

    process.kill(targetPid, 'SIGTERM');
    for (let i = 0; i < 20; i += 1) {
      await sleep(100);
      if (!isProcessAlive(targetPid)) break;
    }
    if (fs.existsSync(pidPath)) {
      try {
        fs.unlinkSync(pidPath);
      } catch {
        // ignore
      }
    }
    console.log(`Stopped ${hostId} process pid=${targetPid}.`);
    return;
  }

  if (sub === 'logs') {
    const logPath = getDaemonLogPath({ ensure: false, hostId });
    if (!fs.existsSync(logPath)) {
      console.log(`No daemon log yet (${logPath}).`);
      return;
    }
    const maxLines = Math.max(1, Math.min(500, Number(values.lines) || 50));
    const lines = fs.readFileSync(logPath, 'utf8').trimEnd().split(/\r?\n/);
    console.log(lines.slice(-maxLines).join('\n'));
    return;
  }

  throw new Error(`Unknown daemon subcommand "${sub}" (expected start|stop|status|logs)`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage();
    return;
  }

  if (cmd === 'doctor') {
    cmdDoctor(rest);
    return;
  }
  if (cmd === 'adapters') {
    cmdAdapters(rest);
    return;
  }
  if (cmd === 'identity') {
    cmdIdentity(rest);
    return;
  }
  if (cmd === 'daemon') {
    await cmdDaemon(rest);
    return;
  }

  throw new Error(`Unknown command "${cmd}"`);
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exit(1);
});
