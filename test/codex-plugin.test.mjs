import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dispatchOfflineInboxItems, inspectSidecarLock, refreshQueuedReceipts } from '../src/sidecar/realtime-sidecar.mjs';
import { openDatabase, readKvStateReadOnly } from '../src/shared/db.mjs';
import { normalizeIdentity } from '../src/shared/config.mjs';
import { codexMessageId, readCodexThreadDirectory } from '../src/hosts/codex-thread.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const id = 'slack-sidebar@slack-sidebar-local';
const server = 'slack-sidebar';

async function until(check, label, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail('Timeout waiting for ' + label);
}

function startDesktop(options) {
  const child = spawn('codex', ['app-server', '--stdio'], options);
  const pending = new Map();
  let nextId = 0;
  child.stderr.resume();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const reply = JSON.parse(line);
    pending.get(reply.id)?.(reply);
  });
  function rpc(method, params = {}, notify = false) {
    const id = notify ? undefined : ++nextId;
    const result = notify ? null : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No reply to ' + method)), 15000);
      pending.set(id, (reply) => {
        pending.delete(id);
        clearTimeout(timer);
        if (reply.error) reject(new Error(method + ': ' + reply.error.message));
        else resolve(reply.result);
      });
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    return result;
  }
  return {
    rpc,
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGTERM'), 1500);
      await exit;
      clearTimeout(timer);
    },
  };
}

function approveMockBot(name, oauth) {
  const callback = new URL(oauth.localCallbackUrl);
  assert.equal(callback.hostname, '127.0.0.1');
  callback.searchParams.set('code', 'code-' + name);
  callback.searchParams.set('state', new URL(oauth.authorizeUrl).searchParams.get('state'));
  return new Promise((resolve, reject) => {
    http.get(callback, { agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
}

test('A busy Codex thread consumes a single queued mention after completion and wakes again when idle', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-queue-')));
  const originalHome = process.env.CODEX_HOME;
  // The fixture only listens on loopback. macOS can otherwise send the
  // simulated Responses requests to a system HTTP proxy.
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    SLACK_SIDEBAR_CHECK_PROTOCOL: process.env.SLACK_SIDEBAR_CHECK_PROTOCOL || '' };
  const db = openDatabase(':memory:');
  let desktop;
  let release;
  let replies = 0;
  // A real Codex writer and a local Responses fixture. Hold the first turn
  // while the worker dispatches the Slack event from a separate process.
  const first = new Promise(resolve => { release = resolve; });
  const server = http.createServer(async (req, res) => {
    req.resume();
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
    const n = ++replies;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (data) => res.write('data: ' + JSON.stringify(data) + '\n\n');
    event({ type: 'response.created', response: { id: 'resp_' + n } });
    if (n === 1) await first;
    const item = { type: 'message', id: 'msg_' + n, role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
    event({ type: 'response.output_item.added', item: { ...item, content: [] } });
    event({ type: 'response.output_item.done', item });
    event({ type: 'response.completed', response: { id: 'resp_' + n, status: 'completed', output: [item] } });
    res.end();
  });
  t.after(async () => {
    release();
    if (originalHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalHome;
    await desktop?.close();
    server.close();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env.CODEX_HOME = home;
  fs.writeFileSync(path.join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "Local test"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
`);
  execFileSync('git', ['init', '-q'], { cwd: home, env });
  desktop = startDesktop({ cwd: home, env });
  const { rpc } = desktop;
  await rpc('initialize', { clientInfo: { name: 'sidebar-test', version: '1' }, capabilities: { experimentalApi: true } });
  rpc('initialized', {}, true);
  const { thread } = await rpc('thread/start', { cwd: home, sandbox: 'read-only', approvalPolicy: 'never' });
  const threadId = thread.id;
  await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'first' }] });
  await until(() => replies === 1, 'busy writer');
  const id = 'test-bot';
  const cfg = { identities: [normalizeIdentity({ id, kind: 'bot', target: { adapter: 'codex', sessionId: threadId } })] };
  db.upsertChannels([{ id: 'C1', name: 'test', kind: 'private_channel' }]);
  db.ensureIdentityChannel(id, 'C1');
  db.claimIdentityLease(id, 'still-polling');
  for (const ts of ['1.1', '1.2']) {
    const event = { identityId: id, channelId: 'C1', ts, matchedRule: 'mention', prompt: '[Slack] test ' + ts };
    db.enqueueIdentityInbox(event);
    await dispatchOfflineInboxItems(db, cfg);
    const row = () => db.listIdentityInbox(id)[0];
    assert.equal(row().status, 'queued', row().detail);
    assert.equal(row().target_conversation_id, threadId);
    if (ts === '1.1') {
      await refreshQueuedReceipts(db, cfg);
      assert.equal(row().status, 'queued');
      // Simulate a restart just after submission and before persisting the ack.
      db.finishInboxItem(row().id, 'pending');
      await dispatchOfflineInboxItems(db, cfg);
      assert.equal(row().status, 'queued');
      const queue = (await rpc('thread/queue/list', { threadId })).data;
      assert.equal(queue.length, 1);
      assert.equal(queue[0].clientUserMessageId, codexMessageId(threadId, row()));
      assert.equal(queue[0].input[0].text, event.prompt);
      release();
    }
    await until(async () => {
      const { data } = await rpc('thread/turns/list', { threadId, limit: 1 });
      return data[0]?.status === 'completed' && data[0].items.some(i => i.clientId === codexMessageId(threadId, row()));
    }, 'automatic wakeup in original writer', 160);
    await refreshQueuedReceipts(db, cfg);
    assert.equal(row().status, 'sent');
    assert.equal(row().delivery_mode, 'codex_queue');
  }
  assert.equal(replies, 3);
  assert.equal((await rpc('thread/queue/list', { threadId })).data.length, 0);
});

test('ChatGPT desktop plugin starts with a clean profile and isolates Slack threads', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-install-'));
  const codexHome = path.join(home, '.codex');
  const data = path.join(home, 'mock-data');
  const market = path.join(home, 'local-market');
  const packageDir = path.join(market, 'plugins/slack-sidebar');
  const configFile = path.join(codexHome, 'config.toml');
  const lockPath = path.join(data, 'sidecar.lock');
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome } };
  const cli = (...args) => JSON.parse(execFileSync('codex', ['plugin', ...args, '--json'], options));
  let desktop;
  try {
    fs.mkdirSync(data);
    fs.mkdirSync(codexHome);
    fs.writeFileSync(configFile, '');
    fs.writeFileSync(path.join(data, 'mock-slack'), '');
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
      schemaVersion: 4, appFactory: { configToken: 'test-config' }, identities: [],
    }));
    fs.cpSync(path.join(root, '.agents/plugins'), path.join(market, '.agents/plugins'), { recursive: true });
    fs.cpSync(path.join(root, 'plugins/slack-sidebar'), packageDir, { recursive: true });
    // Modify only the temporary marketplace source before installation.
    const mcpFile = path.join(packageDir, 'mcp.json');
    const mcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    Object.assign(mcp.mcpServers[server].env, {
      NODE_OPTIONS: '--import=' + new URL('./fixtures/thread-slack.mjs', import.meta.url).href,
      SLACK_SIDEBAR_DATA_DIR: data,
    });
    fs.writeFileSync(mcpFile, JSON.stringify(mcp));
    // Model a chat that was saved before the plugin was installed. Only the
    // isolated CODEX_HOME gets this fixture, and no model turn is started.
    const initialize = async () => {
      desktop = startDesktop(options);
      await desktop.rpc('initialize', { clientInfo: { name: 'sidebar-test', version: '1.0.0' }, capabilities: { experimentalApi: true } });
      desktop.rpc('initialized', {}, true);
    };
    await initialize();
    const previous = (await desktop.rpc('thread/start', { cwd: home, ephemeral: false })).thread.id;
    await desktop.rpc('thread/inject_items', {
      threadId: previous,
      items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Local fixture' }] }],
    });
    await desktop.close();
    cli('marketplace', 'add', market);
    const installed = cli('add', id);
    assert.equal(installed.pluginId, id);
    assert.equal(fs.realpathSync(await readCodexThreadDirectory('codex', previous, { env: options.env })), fs.realpathSync(home));
    await initialize();
    const { rpc } = desktop;
    const { plugin } = await rpc('plugin/read', {
      marketplacePath: path.join(market, '.agents/plugins/marketplace.json'), pluginName: server,
    });
    assert.equal(plugin.summary.id, id);
    assert.equal(plugin.summary.enabled, true);
    assert.equal(plugin.summary.interface.displayName, 'Slack Sidebar App');
    assert.ok(fs.existsSync(plugin.summary.interface.logo));
    assert.deepEqual(plugin.skills.map((skill) => skill.name.split(':').at(-1)).sort(),
      ['slack-diagnostics', 'slack-identity', 'slack-inbox', 'slack-reply', 'slack-search', 'slack-settings', 'slack-sidebar']);
    assert.deepEqual(plugin.mcpServers, [server]);
    const a = (await rpc('thread/resume', { threadId: previous, cwd: home })).thread.id;
    assert.equal(a, previous);
    const b = (await rpc('thread/start', { ephemeral: true, cwd: home })).thread.id;
    const { data: servers } = await rpc('mcpServerStatus/list', { threadId: a, detail: 'full' });
    const live = servers.find((s) => s.pluginId === id);
    assert.equal(live?.runtimeStatus, 'connected');
    assert.deepEqual(live.tools.open_slack_sidebar._meta['openai/ui'].entrypoints, [{ type: 'thread' }, { type: 'global' }]);
    const view = await rpc('mcpServer/resource/read', { threadId: a, server, uri: 'ui://slack-sidebar/app.html' });
    assert.ok(view.contents[0].text === fs.readFileSync(path.join(root, 'dist/app.html'), 'utf8'));
    const call = async (threadId, tool, args = {}) => {
      const r = await rpc('mcpServer/tool/call', { threadId, server, tool, arguments: args });
      assert.ok(!r.isError, r.content[0]?.text);
      assert.equal(r.structuredContent.currentThreadId, threadId);
      return r.structuredContent;
    };
    const create = async (thread, name) => {
      assert.equal((await call(thread, 'open_slack_sidebar')).stage, 'unbound');
      const response = await call(thread, 'app_create_bot_via_factory', { paneId: name, name });
      assert.equal(await approveMockBot(name, response.oauthStatus), 200);
    };
    await Promise.all([create(a, 'Alpha'), create(b, 'Beta')]);
    const state = (thread) => call(thread, 'app_get_bootstrap', { paneId: 'restored-' + thread });
    assert.equal((await state(b)).boundIdentity.name, 'Beta');
    const beat = () => readKvStateReadOnly(path.join(data, 'slack-cache.db'), 'sidecar_heartbeat');
    await until(() => beat()?.activeIdentityCount === 2, 'active identities');
    assert.equal(beat().ownerSource, 'managed');
    const pid = beat().pid;
    fs.writeFileSync(path.join(data, 'history-Alpha'), 'A was away');
    await until(() => beat()?.lastEventAt > 0, 'background message');
    const restored = await state(a);
    assert.equal(restored.boundIdentity.name, 'Alpha');
    assert.equal(restored.activeChannel.id, 'CAlpha');
    assert.deepEqual(restored.channels.map(c => c.id), ['CAlpha']);
    assert.equal(restored.messages[0]?.text, 'A was away');
    assert.deepEqual((await state(b)).messages, []);
    assert.equal(beat().pid, pid);
    const config = fs.readFileSync(configFile, 'utf8');
    assert.ok(config.includes('enabled = true'));
    fs.writeFileSync(configFile, config.replace('enabled = true', 'enabled = false'));
    await until(() => !inspectSidecarLock(lockPath).alive, 'shutdown after disable');
    assert.equal(beat().status, 'stopped');
    // A replaced install must not break the still-connected thread's panel.
    assert.ok(fs.realpathSync(installed.installedPath).startsWith(fs.realpathSync(codexHome) + path.sep));
    fs.renameSync(installed.installedPath, path.join(home, 'replaced-bundle'));
    assert.equal((await call(a, 'open_slack_sidebar')).pluginVersion, installed.version);
    const cachedView = await rpc('mcpServer/resource/read', { threadId: a, server, uri: 'ui://slack-sidebar/app.html' });
    assert.equal(cachedView.contents[0].text, view.contents[0].text);
  } finally {
    await desktop?.close();
    await until(() => !inspectSidecarLock(lockPath).alive, 'worker exit');
    fs.rmSync(home, { recursive: true, force: true });
  }
});
