import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parse as parseYaml } from 'yaml';
import { findClaudeDesktopBinary } from '../src/hosts/claude-code.mjs';
import { findBinaryInPath } from '../src/shared/paths.mjs';
import { readSkills, skillFiles, skillNames as skills } from '../src/shared/skills.mjs';
import { checkCoverage } from '../scripts/check-skills.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const gpt = path.join(root, 'plugins/slack-sidebar');
const claude = path.join(root, 'plugins/claude/slack-sidebar');
const agy = path.join(root, 'plugins/antigravity/slack-sidebar');
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const appHtml = fs.readFileSync(path.join(root, 'dist/app.html'), 'utf8');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-desktop-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'mock-slack'), '');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    schemaVersion: 4, appFactory: { configToken: 'test-config' }, identities: [],
  }));
  return {
    HOME: home, PATH: process.env.PATH,
    NODE_OPTIONS: '--import=' + new URL('./fixtures/thread-slack.mjs', import.meta.url).href,
    SLACK_SIDEBAR_DATA_DIR: home,
  };
}

async function connect(dir, env, localServer) {
  const entry = localServer ?? (fs.existsSync(path.join(dir, 'mcp_config.json'))
    ? json(path.join(dir, 'mcp_config.json')).mcpServers.slack
    : json(path.join(dir, '.mcp.json'))['slack-sidebar']);
  const client = new Client({ name: 'desktop-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: entry.command,
    args: entry.args.map((arg) => arg.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, dir)),
    env: { ...env, ...entry.env },
    cwd: dir,
    stderr: 'ignore',
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  };
  assert.equal(client.getServerVersion().version, json(path.join(root, 'package.json')).version);
  const tools = (await client.listTools()).tools;
  const meta = tools.find((tool) => tool.name === 'open_slack_sidebar')._meta;
  const view = await client.readResource({ uri: meta.ui.resourceUri });
  assert.ok(view.contents[0].text === appHtml, 'must serve the built React view');
  return { call, client, meta, view: view.contents[0], tools };
}

function checkSkillPackage(dir) {
  assert.deepEqual(fs.readdirSync(path.join(dir, 'skills')).sort(), skills);
  for (const file of skillFiles) {
    assert.ok(fs.readFileSync(path.join(dir, file)).equals(fs.readFileSync(path.join(root, file))), file);
  }
}

test('clients ship the same server, background worker, UI and shared skills', () => {
  for (const dir of [gpt, claude, agy]) {
    checkSkillPackage(dir);
    for (const name of ['src/server/mcp-server.mjs', 'src/sidecar/realtime-sidecar.mjs', 'dist/app.html']) {
      assert.ok(fs.readFileSync(path.join(dir, name)).equals(fs.readFileSync(path.join(gpt, name))), name);
    }
  }
});

test('/slack-sidebar in Claude Code runs open_slack_sidebar without a permission prompt', () => {
  const [sidebar] = readSkills(claude).filter((skill) => skill.name === 'slack-sidebar');
  const server = Object.keys(json(path.join(claude, '.mcp.json')))[0];
  const plugin = json(path.join(claude, '.claude-plugin/plugin.json')).name;
  // The skill pre-approves the plugin's own open_slack_sidebar and nothing else.
  assert.equal(parseYaml(sidebar.frontmatter)['allowed-tools'], `mcp__plugin_${plugin}_${server}__open_slack_sidebar`);
  assert.ok(sidebar.tools.some(({ tool }) => tool === 'open_slack_sidebar'));
  assert.ok(!fs.existsSync(path.join(claude, 'commands')));
});

async function authorize(call, name) {
  const { oauthStatus } = await call('app_create_bot_via_factory', { paneId: name, name });
  const url = new URL(oauthStatus.localCallbackUrl);
  assert.equal(url.hostname, '127.0.0.1');
  url.searchParams.set('code', 'code-' + name);
  url.searchParams.set('state', new URL(oauthStatus.authorizeUrl).searchParams.get('state'));
  const status = await new Promise((resolve, reject) => {
    http.get(url, { agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 200);
}

// Run every model operation through the real bundle, including write paths.
// The temporary home and fetch fixture keep all credentials and messages local.
for (const [host, dir] of [['codex', gpt], ['claude-code', claude], ['claude-desktop', claude], ['antigravity', agy]]) {
  test(host + ' executes every skill tool against isolated Slack fixtures', async (t) => {
    const env = fixture(t);
    const conversationId = 'skills-' + host;
    const chat = host === 'claude-desktop';
    fs.writeFileSync(path.join(env.HOME, 'history-Alpha'), 'Local fixture');
    const { client, tools } = await connect(dir, env, {
      command: process.execPath, args: [path.join(dir, 'src/server/mcp-server.mjs')],
      env: { SLACK_SIDEBAR_HOST: host, SLACK_SIDEBAR_POLL_MODE: 'disabled', CLAUDE_CODE_SESSION_ID: conversationId },
    });
    t.after(() => client.close());
    const called = new Set();
    let slackViewId;
    const call = async (name, args = {}) => {
      const result = await client.callTool({
        name, arguments: slackViewId ? { ...args, slackViewId } : args,
        _meta: host === 'codex' ? { threadId: conversationId } : {},
      });
      assert.ok(!result.isError, name + ' ' + result.content[0]?.text);
      if (!name.startsWith('app_')) called.add(name);
      return result.structuredContent;
    };
    const panel = await call('open_slack_sidebar');
    if (chat) {
      slackViewId = panel.slackViewId;
      await call('app_get_bootstrap', { paneId: slackViewId, conversationScope: 'c'.repeat(64) });
    }
    await authorize(call, 'Alpha');
    const [bot] = (await call('slack_list_identities')).identities;
    const identityId = bot.id;
    if (!chat) await call('slack_bind_conversation', { identityId, conversationId, adapter: host });
    const [channel] = (await call('slack_list_channels', { identityId, refresh: true })).channels;
    assert.equal(channel.id, 'CAlpha');
    const scope = { identityId, channelId: channel.id };
    const [parent] = (await call('slack_read_messages', { ...scope, refresh: true })).messages;
    assert.equal(parent.text, 'Local fixture');
    await call('slack_get_active_context', { identityId });
    const found = await call('slack_search_messages', { ...scope, query: 'fixture' });
    assert.equal(found.results[0].ts, parent.ts);
    const thread = { ...scope, threadTs: parent.ts };
    const { message } = await call('slack_send_message', { ...thread, text: 'Reply', quoteTs: parent.ts });
    assert.ok((await call('slack_read_thread', thread)).messages.some(m => m.ts === message.ts));
    await call('slack_delete_message', { ...scope, ts: message.ts });
    assert.ok(!(await call('slack_read_thread', thread)).messages.some(m => m.ts === message.ts));
    assert.ok((await call('slack_set_watch_channel', { ...scope, watched: true })).channel.watched);
    assert.ok((await call('slack_set_channel_mute', { ...scope, muted: true })).channel.muted);
    await call('slack_update_config', { identityId, listenScope: 'active_only' });
    assert.equal((await call('slack_get_config', { identityId })).selectedIdentity.listenScope, 'active_only');
    assert.equal((await call('slack_sidecar_status', { identityId })).activeHostId, host);
    const exposed = tools.filter(tool => (tool._meta?.ui?.visibility ?? ['model']).includes('model'));
    assert.deepEqual([...called].sort(), exposed.map(tool => tool.name).sort());
  });
}

test('Claude Chat loads the shared panel, isolates OAuth and restores after background sync', async (t) => {
  const env = fixture(t);
  const config = path.join(env.HOME, 'Library/Application Support/Claude/claude_desktop_config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const original = { preferences: { example: true }, mcpServers: { other: { command: 'other' } } };
  fs.writeFileSync(config, JSON.stringify(original));
  const install = (action) => execFileSync(process.execPath, [path.join(root, 'scripts/claude-desktop.mjs'), action],
    { env: { HOME: env.HOME, PATH: env.PATH } });
  install('install');
  const entry = json(config).mcpServers['slack-sidebar'];
  assert.equal(entry.env.SLACK_SIDEBAR_HOST, 'claude-desktop');
  assert.equal(entry.env.SLACK_SIDEBAR_POLL_MODE, 'managed');
  const installed = path.resolve(path.dirname(entry.args[0]), '../..');
  checkSkillPackage(installed);
  install('install');
  assert.deepEqual(json(config).mcpServers['slack-sidebar'], entry);
  t.after(() => { if (fs.existsSync(config)) install('uninstall'); });
  const start = () => connect(claude, env, entry);
  let server = await start();
  t.after(() => server.client.close());
  assert.equal(server.view._meta.ui.preferredDisplayMode, 'fullscreen');
  assert.deepEqual(Object.keys(server.meta), ['ui']);
  assert.ok(!server.tools.some(tool => tool.name === 'slack_bind_conversation'));
  const coverage = checkCoverage('claude-desktop', readSkills(installed), server.tools);
  assert.equal(coverage.skills, 7);
  assert.equal(coverage.covered, 14);
  assert.equal((await server.client.listResources()).resources.length, 1);
  assert.equal((await server.call('app_get_bootstrap')).awaitingView, true);
  const open = async (letter) => {
    const { slackViewId } = await server.call('open_slack_sidebar');
    const conversationScope = letter?.repeat(64);
    const call = (name, args = {}) => server.call(name, { ...args, slackViewId });
    const bootstrap = () => call('app_get_bootstrap', { paneId: slackViewId, conversationScope, displayMode: 'fullscreen' });
    const state = await bootstrap();
    return { slackViewId, state, call, bootstrap };
  };
  const a = await open('a');
  const b = await open('b');
  assert.notEqual(a.state.currentThreadId, b.state.currentThreadId);
  assert.equal(a.state.stage, 'unbound');
  await Promise.all([authorize(a.call, 'Alpha'), authorize(b.call, 'Beta')]);
  const alpha = (await a.bootstrap()).boundIdentity;
  const report = JSON.parse(execFileSync(process.execPath,
    [path.join(root, 'src/cli/index.mjs'), 'doctor', '--host', 'claude-desktop', '--json'],
    { env: { HOME: env.HOME, PATH: env.PATH, SLACK_SIDEBAR_DATA_DIR: env.HOME }, encoding: 'utf8' }));
  assert.equal(report.profiles[0].lastPanel.scope, 'conversation');
  assert.equal(report.profiles[0].lastPanel.displayMode, 'fullscreen');
  assert.equal(report.profiles[0].pollMode, 'managed');
  assert.equal(alpha.target.adapter, 'claude-desktop');
  assert.equal(alpha.target.sessionId, a.state.currentThreadId);
  assert.equal((await b.bootstrap()).boundIdentity.name, 'Beta');
  const conflict = await b.call('app_bind_pane_identity', { paneId: 'Beta', identityId: alpha.id });
  assert.equal(conflict.bound, false, 'switching a Bot across conversations requires explicit takeover');
  assert.deepEqual((await b.call('slack_list_identities')).identities.map(x => x.name), ['Beta']);
  for (const [name, args] of [
    ['app_get_bootstrap', { slackViewId: a.slackViewId, conversationScope: 'b'.repeat(64) }],
    ['slack_update_config', { slackViewId: b.slackViewId, identityId: alpha.id, enabled: false }],
    ['app_get_bootstrap', { slackViewId: '11111111-1111-4111-8111-111111111111' }],
  ]) assert.ok((await server.client.callTool({ name, arguments: args })).isError, name);
  const fallback = await open();
  assert.equal(fallback.state.stage, 'unbound');
  assert.match(fallback.state.currentThreadId, /^view-/);
  const denied = await fallback.call('app_bind_pane_identity', { paneId: 'quick-panel', identityId: alpha.id });
  assert.equal(denied.bound, false, 'an independent panel cannot silently take a chat Bot');
  await authorize(fallback.call, 'Quick');
  const independent = await fallback.bootstrap();
  assert.equal(independent.boundIdentity.name, 'Quick');
  assert.equal(independent.boundIdentity.target.sessionId, fallback.state.currentThreadId);
  assert.equal((await a.bootstrap()).boundIdentity.name, 'Alpha');
  assert.equal((await open()).state.stage, 'unbound', 'new views must not adopt the last Bot');
  const initial = (await a.call('slack_sidecar_status')).sidecar;
  await server.client.close();
  fs.writeFileSync(path.join(env.HOME, 'history-Alpha'), 'While Alpha was away');
  server = await start();
  const deadline = Date.now() + 20000;
  let live;
  do {
    await delay(200);
    live = (await b.call('slack_sidecar_status')).sidecar;
  } while ((!live.running || !live.lastEventAt) && Date.now() < deadline);
  assert.equal(live.ownerSource, 'managed');
  assert.equal(live.pid, initial.pid);
  assert.deepEqual((await b.bootstrap()).messages, []);
  const again = await open('a');
  assert.equal(again.state.boundIdentity.name, 'Alpha');
  assert.equal(again.state.activeChannel.id, 'CAlpha');
  assert.deepEqual(again.state.channels.map(c => c.id), ['CAlpha']);
  assert.equal(again.state.messages[0]?.text, 'While Alpha was away');
  assert.equal((await fallback.bootstrap()).currentThreadId, fallback.state.currentThreadId);
  assert.equal((await fallback.bootstrap()).boundIdentity.name, 'Quick', 'the saved view survives a connector restart');
  install('uninstall');
  assert.deepEqual(json(config), original);
  await server.client.close();
});

test('Claude hands polling to the remaining session, isolates messages and restores a reopened session', async (t) => {
  const env = fixture(t);
  const start = (id) => connect(claude, { ...env, CLAUDE_CODE_SESSION_ID: id });
  const a = await start('session-a');
  t.after(() => a.client.close());
  const b = await start('session-b');
  t.after(() => b.client.close());
  assert.equal(a.meta['openai/ui'], undefined);
  assert.equal(a.meta['com.google.antigravity/ui'], undefined);
  await Promise.all([authorize(a.call, 'Alpha'), authorize(b.call, 'Beta')]);
  const { boundIdentity, activeChannel, pollMode } = await a.call('open_slack_sidebar');
  assert.equal(pollMode, 'embedded');
  assert.equal(boundIdentity.target.adapter, 'claude-code');
  assert.equal(boundIdentity.target.sessionId, 'session-a');
  assert.equal(activeChannel.id, 'CAlpha');
  assert.equal((await b.call('open_slack_sidebar')).boundIdentity.name, 'Beta');
  const denied = await b.client.callTool({
    name: 'slack_update_config', arguments: { identityId: boundIdentity.id, enabled: false },
  });
  assert.ok(denied.isError);
  const stale = await a.client.callTool({
    name: 'open_slack_sidebar', arguments: { conversationId: 'session-b' },
  });
  assert.ok(stale.isError, 'detect CLI session changes before restoring the wrong view');
  const before = fs.readFileSync(path.join(env.HOME, 'config.json'), 'utf8');
  const original = (await a.call('slack_sidecar_status')).sidecar;
  await a.client.close();
  // Only session B is left. Its standby poller must pick up A's messages
  // before A reconnects, without exposing them in B's current channel.
  fs.writeFileSync(path.join(env.HOME, 'history-Alpha'), 'While Alpha was away');
  const deadline = Date.now() + 20_000;
  let active;
  do {
    await delay(200);
    active = (await b.call('slack_sidecar_status')).sidecar;
  } while ((!active.running || active.pid === original.pid || !active.lastEventAt) && Date.now() < deadline);
  assert.notEqual(active.pid, original.pid);
  assert.equal(active.ownerSource, 'embedded');
  assert.ok(active.running && active.lastEventAt > 0);
  assert.deepEqual((await b.call('open_slack_sidebar')).messages, []);
  const again = await start('session-a');
  t.after(() => again.client.close());
  const state = await again.call('app_get_bootstrap', { paneId: 'new-a' });
  assert.equal(state.boundIdentity.name, 'Alpha');
  assert.equal(state.activeChannel.id, 'CAlpha');
  assert.deepEqual(state.channels.map(c => c.id), ['CAlpha']);
  assert.equal(state.messages[0]?.text, 'While Alpha was away');
  const manual = await start('');
  t.after(() => manual.client.close());
  assert.equal((await manual.call('open_slack_sidebar')).stage, 'unbound');
  assert.equal(fs.readFileSync(path.join(env.HOME, 'config.json'), 'utf8'), before);
});

test('Antigravity retains native entrypoints and exactly one external Sidecar', async (t) => {
  const env = fixture(t);
  const pane = await connect(agy, env);
  t.after(() => pane.client.close());
  assert.deepEqual(pane.meta['com.google.antigravity/ui'].entrypoints.map((i) => i.type), ['aux_pane', 'global']);
  assert.equal(pane.meta['openai/ui'], undefined);
  const initial = await pane.call('open_slack_sidebar');
  assert.equal(initial.pollMode, 'external');
  assert.equal(initial.sidecar.running, false);
  const cwd = path.join(agy, 'sidecars/realtime');
  const config = json(path.join(cwd, 'sidecar.json'));
  const child = spawn(config.command, config.args, { cwd, env, stdio: 'ignore' });
  try {
    let status;
    for (let i = 0; i < 80; i++) {
      status = (await pane.call('slack_sidecar_status')).sidecar;
      if (status.running) break;
      await delay(50);
    }
    assert.equal(status.pid, child.pid);
    assert.equal(status.ownerSource, 'sidecar');
    assert.equal(status.hostId, 'antigravity');
    await Promise.all([authorize(pane.call, 'Alpha'), authorize(pane.call, 'Beta')]);
    const pool = (await pane.call('slack_list_identities')).identities;
    for (const { id, name } of pool) {
      await pane.call('slack_bind_conversation', { identityId: id, conversationId: 'agy-' + name });
    }
    assert.equal(pool.length, 2);
    assert.equal((await pane.call('open_slack_sidebar', { conversationId: 'agy-Beta' })).boundIdentity.name, 'Beta');
    await pane.client.close();
    assert.doesNotThrow(() => process.kill(child.pid, 0));
    fs.writeFileSync(path.join(env.HOME, 'history-Alpha'), 'While Alpha was away');
    const again = await connect(agy, env);
    t.after(() => again.client.close());
    const deadline = Date.now() + 20_000;
    let live;
    do {
      await delay(200);
      live = (await again.call('slack_sidecar_status')).sidecar;
    } while (!live.lastEventAt && Date.now() < deadline);
    assert.equal(live.pid, child.pid);
    const a = await again.call('open_slack_sidebar', { conversationId: 'agy-Alpha' });
    assert.equal(a.boundIdentity.name, 'Alpha');
    assert.equal(a.messages[0]?.text, 'While Alpha was away');
    assert.deepEqual((await again.call('open_slack_sidebar', { conversationId: 'agy-Beta' })).messages, []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
  }
});

async function waitForSidecar(check, description) {
  for (let i = 0; i < 120; i++) {
    if (check()) return;
    await delay(50);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('Antigravity replacement retires both the old lock holder and standby at the same version', async (t) => {
  const env = fixture(t);
  const installed = path.join(env.HOME, 'slack-sidebar');
  const lock = path.join(env.HOME, 'sidecar.lock');
  fs.cpSync(agy, installed, { recursive: true });
  const cwd = path.join(installed, 'sidecars/realtime');
  const config = json(path.join(cwd, 'sidecar.json'));
  const workers = [];
  function launch() {
    const child = spawn(config.command, config.args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    child.logs = '';
    child.stderr.on('data', chunk => { child.logs += chunk; });
    workers.push(child);
    return child;
  }
  try {
    const active = launch();
    await waitForSidecar(() => fs.existsSync(lock) && json(lock).pid === active.pid, 'original owner');
    const mcp = await connect(installed, env);
    t.after(() => mcp.client.close());
    let disconnected = false;
    mcp.client.onclose = () => { disconnected = true; };
    assert.equal((await mcp.call('slack_sidecar_status')).sidecar.pid, active.pid);
    const standby = launch();
    await waitForSidecar(() => standby.logs.includes('standby waiting'), 'standby');
    // Reproduce the installer moving the old directory out of the way.
    fs.renameSync(installed, path.join(env.HOME, 'previous'));
    fs.cpSync(agy, installed, { recursive: true });
    await waitForSidecar(() => active.exitCode === 0 && standby.exitCode === 0, 'old processes to exit');
    await waitForSidecar(() => disconnected, 'previous MCP transport to close');
    assert.ok(!fs.existsSync(lock));
    const next = launch();
    await waitForSidecar(() => fs.existsSync(lock) && json(lock).pid === next.pid, 'replacement owner');
    fs.rmSync(path.join(installed, 'plugin.json'));
    await waitForSidecar(() => next.exitCode === 0 && !fs.existsSync(lock), 'uninstall');
  } finally {
    await Promise.all(workers.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }));
  }
});

test('Antigravity Sidecar releases its own lock when its launching host exits', async (t) => {
  const env = fixture(t);
  const lock = path.join(env.HOME, 'sidecar.lock');
  const cwd = path.join(agy, 'sidecars/realtime');
  const host = spawn(process.execPath, ['-e', `
    const {command, args} = require('./sidecar.json');
    const worker = require('node:child_process').spawn(command, args, { stdio: 'ignore' });
    process.send(worker.pid);
    process.once('message', () => process.exit(0));
  `], { cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const [pid] = await once(host, 'message');
  try {
    await waitForSidecar(() => fs.existsSync(lock) && json(lock).pid === pid, 'host-owned Sidecar');
    const exit = once(host, 'exit');
    host.send('quit');
    await exit;
    await waitForSidecar(() => !fs.existsSync(lock), 'orphan to release lock');
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGTERM');
    if (fs.existsSync(lock) && json(lock).pid === pid) process.kill(pid, 'SIGTERM');
  }
});

test('Antigravity installer restores the enabled state on failure and keeps disabled installs disabled', (t) => {
  const { HOME, PATH } = fixture(t);
  const env = { HOME, PATH: HOME + path.delimiter + PATH };
  const script = path.join(root, 'scripts/install-antigravity.mjs');
  const state = path.join(HOME, 'installed.json');
  const before = { name: 'slack-sidebar', version: '4.1.1', enabled: true };
  fs.writeFileSync(state, JSON.stringify(before));
  fs.writeFileSync(path.join(HOME, 'agy'), `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.HOME + '/installed.json';
const installed = JSON.parse(fs.readFileSync(file));
switch (process.argv[3]) {
  case 'validate': break;
  case 'list': console.log(JSON.stringify([installed])); break;
  case 'disable': installed.enabled = false; break;
  case 'enable': installed.enabled = true; break;
  case 'install':
    if (installed.enabled) process.exit(2);
    if (process.env.REJECT_INSTALL) process.exit(3);
    installed.enabled = true;
    installed.version = require(process.argv[4] + '/plugin.json').version;
    break;
  default: process.exit(4);
}
fs.writeFileSync(file, JSON.stringify(installed));
`, { mode: 0o755 });
  assert.throws(() => execFileSync(process.execPath, [script], {
    env: { ...env, REJECT_INSTALL: '1' }, stdio: 'pipe',
  }), /plugin install/);
  assert.deepEqual(json(state), before);
  fs.writeFileSync(state, JSON.stringify({ ...before, enabled: false }));
  execFileSync(process.execPath, [script], { env, stdio: 'pipe' });
  assert.deepEqual(json(state), { ...before, version: json(path.join(agy, 'plugin.json')).version, enabled: false });
});

test('native Claude CLI validates and loads all seven skills and the plugin MCP', (t) => {
  const cli = findBinaryInPath('claude') || findClaudeDesktopBinary();
  if (!cli) return t.skip('Claude Code is not installed');
  const { HOME, PATH } = fixture(t);
  const env = { HOME, PATH, CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  const run = (...args) => execFileSync(cli, args, { env, cwd: HOME, timeout: 25000, encoding: 'utf8' });
  const market = path.dirname(claude);
  for (const file of [claude, path.join(market, '.claude-plugin/marketplace.json')]) {
    assert.ok(JSON.parse(run('plugin', 'validate', file, '--strict', '--json')).success);
  }
  run('plugin', 'marketplace', 'add', market, '--json');
  const name = 'slack-sidebar@slack-sidebar-local';
  run('plugin', 'install', name, '--scope', 'user', '--json');
  assert.ok(JSON.parse(run('plugin', 'list', '--json')).some((p) => p.id === name && p.enabled));
  const details = run('plugin', 'details', name);
  for (const skill of skills) assert.ok(details.includes(skill));
  assert.match(run('mcp', 'get', 'plugin:slack-sidebar:slack-sidebar'), /Connected/);
});

test('native Antigravity CLI validates and installs the package outside the live profile', (t) => {
  const cli = findBinaryInPath('agy') || path.join(os.homedir(), '.gemini/bin/agy');
  if (!fs.existsSync(cli)) return t.skip('Antigravity CLI is not installed');
  const { HOME, PATH } = fixture(t);
  const run = (...args) => execFileSync(cli, ['plugin', ...args], {
    env: { HOME, PATH }, cwd: HOME, timeout: 20000, encoding: 'utf8',
  });
  const report = JSON.parse(run('validate', agy, '--strict', '--json'));
  assert.equal(report.components.sidecars, 1);
  assert.equal(report.components.skills, 7);
  run('install', agy);
  const installed = JSON.parse(run('list', '--json')).find((p) => p.name === 'slack-sidebar');
  assert.ok(installed.enabled && installed.path.startsWith(HOME));
  assert.deepEqual(installed.skills.sort(), skills);
  assert.deepEqual(installed.mcpServers, ['slack']);
});
