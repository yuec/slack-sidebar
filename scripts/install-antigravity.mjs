import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { findBinaryInPath, getDaemonLockPath } from '../src/shared/paths.mjs';
import { inspectSidecarLock } from '../src/sidecar/realtime-sidecar.mjs';

const dir = fileURLToPath(new URL('../plugins/antigravity/slack-sidebar/', import.meta.url));
const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
const agy = findBinaryInPath('agy') || path.join(os.homedir(), '.gemini/bin/agy');
const run = (...args) => execFileSync(agy, ['plugin', ...args], { encoding: 'utf8', timeout: 30000 });
const current = () => {
  const list = JSON.parse(run('list', '--json'));
  return (list.plugins ?? list).find(item => item.name === name);
};
const lock = () => inspectSidecarLock(getDaemonLockPath({ hostId: 'antigravity', ensure: false }));

run('validate', dir, '--strict');
const before = current();
const old = lock();
// Antigravity can reuse an MCP command across identical reinstalls. Give the
// running host a chance to unload that command before replacing the files.
try {
  if (before?.enabled) {
    run('disable', name);
    await delay(1000); // The native host reloads its MCP configuration asynchronously.
    if (old.alive && old.source === 'sidecar') {
      const deadline = Date.now() + 2000;
      while (lock().pid === old.pid && Date.now() < deadline) await delay(100);
    }
  }
  run('install', dir);
} finally {
  // Restore the user's preference even if the installer rejected the update.
  if (before?.enabled) run('enable', name);
  else if (before && current()?.enabled) run('disable', name);
}
const installed = current();
if (installed?.version !== version || (before && installed.enabled !== before.enabled)) {
  throw new Error('Antigravity did not register the expected Slack Sidebar version and enabled state.');
}
console.log(`Antigravity installed ${name} ${version} (enabled=${installed.enabled}).`);
