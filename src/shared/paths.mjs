import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function getPluginRoot() {
  return PLUGIN_ROOT;
}

export function getDefaultDataDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.slack-sidebar');
}

export function getActiveHostId({ hostId = undefined, env = process.env } = {}) {
  const raw = String(hostId ?? env?.SLACK_SIDEBAR_HOST ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return 'antigravity';
  const clean = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'antigravity';
}

export function getActivePollMode({ env = process.env, hostId = undefined } = {}) {
  const resolvedHost = getActiveHostId({ hostId, env });
  // Plugin manifests set a default poll mode even in an agent child process.
  if (env?.SLACK_SIDEBAR_DISPATCH === '1') return 'disabled';
  const explicit = String(env?.SLACK_SIDEBAR_POLL_MODE || '')
    .trim()
    .toLowerCase();
  if (['external', 'embedded', 'disabled', 'managed'].includes(explicit)) {
    return explicit;
  }
  if (resolvedHost === 'antigravity' || resolvedHost === 'all') {
    return 'external';
  }
  if (resolvedHost === 'codex' || resolvedHost === 'claude-desktop') return 'managed';
  return 'embedded';
}

export function getDefaultHostDataDir(
  hostId = getActiveHostId(),
  homeDir = os.homedir()
) {
  const resolved = getActiveHostId({ hostId, env: {} });
  return path.join(getDefaultDataDir(homeDir), 'hosts', resolved);
}

export function hasPersistedState(dir) {
  if (!dir) return false;
  try {
    return (
      fs.existsSync(path.join(dir, 'config.json')) ||
      fs.existsSync(path.join(dir, 'slack-cache.db'))
    );
  } catch {
    return false;
  }
}

export function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export function getDataDirResolution({
  hostId = undefined,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const resolvedHost = getActiveHostId({ hostId, env });
  const defaultDir = getDefaultHostDataDir(resolvedHost, homeDir);
  const custom = String(env?.SLACK_SIDEBAR_DATA_DIR || '').trim();
  return {
    dir: custom ? path.resolve(custom) : defaultDir,
    source: custom ? 'env' : 'host_default',
    hostId: resolvedHost,
    defaultDir,
  };
}

export function getRuntimeDirResolution({
  hostId = undefined,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const resolvedHost = getActiveHostId({ hostId, env });
  const envRuntime = String(env?.SLACK_SIDEBAR_RUNTIME_DIR || '').trim();
  if (envRuntime) {
    return {
      dir: path.resolve(envRuntime),
      source: 'env_runtime',
      hostId: resolvedHost,
    };
  }
  const envData = String(env?.SLACK_SIDEBAR_DATA_DIR || '').trim();
  if (envData) {
    return {
      dir: path.resolve(envData),
      source: 'env_data',
      hostId: resolvedHost,
    };
  }
  return {
    dir: path.join(getDefaultHostDataDir(resolvedHost, homeDir), 'run'),
    source: 'host_default',
    hostId: resolvedHost,
  };
}

export function getDataDir(opts = {}) {
  return ensureDir(getDataDirResolution(opts).dir);
}

export function getRuntimeDir(opts = {}) {
  return ensureDir(getRuntimeDirResolution(opts).dir);
}

export function getDbPath(opts = {}) {
  return path.join(getDataDir(opts), 'slack-cache.db');
}

export function getConfigPath(opts = {}) {
  return path.join(getDataDir(opts), 'config.json');
}

export function getDaemonPidPath({ ensure = true, ...opts } = {}) {
  const dir = ensure ? getRuntimeDir(opts) : getRuntimeDirResolution(opts).dir;
  return path.join(dir, 'sidecar-daemon.pid');
}

export function getDaemonLockPath({ ensure = true, ...opts } = {}) {
  const dir = ensure ? getRuntimeDir(opts) : getRuntimeDirResolution(opts).dir;
  return path.join(dir, 'sidecar.lock');
}

export function getDaemonLogPath({ ensure = true, ...opts } = {}) {
  const dir = ensure ? getRuntimeDir(opts) : getRuntimeDirResolution(opts).dir;
  return path.join(dir, 'sidecar-daemon.log');
}

export function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function findBinaryInPath(binaryName, env = process.env) {
  const name = String(binaryName || '').trim();
  if (!name) return '';
  const pathDirs = String(env?.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function compareSemverDesc(a, b) {
  const splitParts = (v) =>
    String(v || '')
      .split(/[^0-9]+/)
      .filter(Boolean)
      .map((n) => Number.parseInt(n, 10));
  const pa = splitParts(a);
  const pb = splitParts(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const na = Number.isFinite(pa[i]) ? pa[i] : 0;
    const nb = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (na !== nb) return nb - na;
  }
  return String(b || '').localeCompare(String(a || ''));
}

export function getAgentApiResolution() {
  const envBin = process.env.SLACK_SIDEBAR_AGENTAPI_BIN?.trim();
  if (envBin) {
    const isPath = envBin.includes(path.sep) || envBin.startsWith('.');
    return {
      bin: envBin,
      found: isPath ? isExecutableFile(path.resolve(envBin)) : Boolean(findBinaryInPath(envBin)),
      source: 'env',
    };
  }

  const antigravityDefault = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');
  if (isExecutableFile(antigravityDefault)) {
    return {
      bin: antigravityDefault,
      found: true,
      source: 'antigravity_default',
    };
  }

  const inPath = findBinaryInPath('agentapi');
  if (inPath) {
    return {
      bin: inPath,
      found: true,
      source: 'path',
    };
  }

  return {
    bin: 'agentapi',
    found: false,
    source: 'fallback',
  };
}
