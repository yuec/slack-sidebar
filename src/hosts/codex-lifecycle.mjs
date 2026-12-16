import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { getPluginRoot } from '../shared/paths.mjs';

// A thread's stdio transport can disappear during normal navigation. The desktop
// process can also outlive a disabled plugin. Watch the actual installation,
// independently of the lifetime of any one sidebar.
export function createCodexPollingGuard({
  root = getPluginRoot(),
  env = process.env,
  home = os.homedir(),
} = {}) {
  const pluginId = env.SLACK_SIDEBAR_PLUGIN_ID;
  // The host may omit CODEX_HOME from the MCP process environment. For a
  // versioned local install, use the home that owns this particular cache.
  const cache = path.resolve(root, '../../..');
  const cached = pluginId && path.basename(cache) === 'cache' &&
    path.basename(path.dirname(cache)) === 'plugins';
  const codexHome = cached ? path.resolve(cache, '../..') : env.CODEX_HOME || path.join(home, '.codex');
  const file = path.join(codexHome, 'config.toml');
  let previousStamp;
  let enabled = true;
  return () => {
    if (!pluginId) return true;
    if (!fs.existsSync(path.join(root, 'plugin.json'))) return false;
    try {
      const { mtimeMs, size, ino } = fs.statSync(file);
      const stamp = [mtimeMs, size, ino].join('/');
      if (stamp === previousStamp) return enabled;
      const config = parse(fs.readFileSync(file, 'utf8'));
      const entry = config.plugins?.[pluginId];
      enabled = entry?.enabled === true;
      previousStamp = stamp;
      return enabled;
    } catch {
      // A missing or unreadable installation must never start a new worker.
      return false;
    }
  };
}
