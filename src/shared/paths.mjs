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
