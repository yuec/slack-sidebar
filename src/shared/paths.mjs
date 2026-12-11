import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getDataDir() {
  const dir = process.env.SLACK_SIDEBAR_DATA_DIR
    ? path.resolve(process.env.SLACK_SIDEBAR_DATA_DIR)
    : path.join(os.homedir(), '.gemini', 'antigravity', 'slack-sidebar-data');

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export function getDbPath() {
  return path.join(getDataDir(), 'slack-cache.db');
}

export function getConfigPath() {
  return path.join(getDataDir(), 'config.json');
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function getAgentApiResolution() {
  const envBin = process.env.SLACK_SIDEBAR_AGENTAPI_BIN?.trim();
  if (envBin) {
    const isPath = envBin.includes(path.sep) || envBin.startsWith('.');
    return {
      bin: envBin,
      found: isPath ? isExecutableFile(path.resolve(envBin)) : true,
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

  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'agentapi');
    if (isExecutableFile(candidate)) {
      return {
        bin: candidate,
        found: true,
        source: 'path',
      };
    }
  }

  return {
    bin: 'agentapi',
    found: false,
    source: 'fallback',
  };
}

export function resolveAgentApiBin() {
  return getAgentApiResolution().bin;
}
