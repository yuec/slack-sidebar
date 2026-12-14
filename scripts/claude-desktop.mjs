import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { skillFiles } from '../src/shared/skills.mjs';

const action = process.argv[2];
if (!['install', 'uninstall'].includes(action)) throw new Error('Expected install or uninstall');
const name = 'slack-sidebar';
const bundle = fileURLToPath(new URL('../plugins/claude/slack-sidebar/', import.meta.url));
const base = path.join(os.homedir(), '.slack-sidebar', 'clients', 'claude-desktop');
const config = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
const before = () => fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
const previous = before();
const settings = JSON.parse(previous || '{}');
const servers = settings.mcpServers ??= {};
const current = servers[name];
if (current && (current.env?.SLACK_SIDEBAR_HOST !== 'claude-desktop' ||
    !current.args?.[0]?.startsWith(base + path.sep))) {
  throw new Error('Claude already has an unrelated slack-sidebar server. No changes made.');
}

if (action === 'install') {
  const manifest = '.claude-plugin/plugin.json';
  const main = 'src/server/mcp-server.mjs';
  const files = [manifest, main, 'src/sidecar/realtime-sidecar.mjs', 'dist/app.html', 'LICENSE', ...skillFiles];
  const data = files.map(file => fs.readFileSync(path.join(bundle, file)));
  const version = JSON.parse(data[0]).version;
  const hash = createHash('sha256');
  for (const bytes of data) hash.update(bytes);
  const dest = path.join(base, version + '-' + hash.digest('hex').slice(0, 12));
  for (const [i, file] of files.entries()) {
    const output = path.join(dest, file);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    if (fs.existsSync(output) && fs.readFileSync(output).equals(data[i])) continue;
    fs.writeFileSync(output, data[i], { mode: 0o600 });
  }
  servers[name] = {
    command: fs.realpathSync(process.execPath),
    args: [path.join(dest, main)],
    env: {
      SLACK_SIDEBAR_HOST: 'claude-desktop',
      SLACK_SIDEBAR_POLL_MODE: 'managed',
      SLACK_SIDEBAR_DESKTOP_CONFIG: config,
    },
  };
} else {
  if (!current) process.exit(0);
  delete servers[name];
  if (!Object.keys(servers).length) delete settings.mcpServers;
}

const next = JSON.stringify(settings, null, 2) + '\n';
if (next !== previous) {
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  const tmp = config + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, next, { mode: 0o600, flag: 'wx' });
    if (before() !== previous) throw new Error('Claude changed its configuration. Retry after closing Claude.');
    fs.renameSync(tmp, config);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
console.log('Claude Desktop Slack Sidebar ' + action + ' complete. Restart Claude to apply.');
