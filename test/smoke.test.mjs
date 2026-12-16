import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const directLoopbackAgent = new http.Agent({ keepAlive: false, proxyEnv: {} });

function httpGetLocal(url) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.get(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        agent: directLoopbackAgent,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body });
        });
      }
    );
    req.on('error', reject);
  });
}

const __filename = fileURLToPath(import.meta.url);
// Each host's plugin sets SLACK_SIDEBAR_HOST and nothing defaults it. These
// tests run as Antigravity unless a test names another host.
process.env.SLACK_SIDEBAR_HOST = 'antigravity';
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createJsonRpcClient(child) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const nonJsonStdout = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        nonJsonStdout.push(line);
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 8000);
      pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  return { request, notify, nonJsonStdout };
}

test('built UI bundle exists, is self-contained, and is under 10 MiB', () => {
  const htmlPath = path.join(PLUGIN_ROOT, 'dist', 'app.html');
  assert.ok(fs.existsSync(htmlPath), 'dist/app.html must exist');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(html.includes('<style>') && html.includes('<script>'));
  assert.ok(!html.includes('<script src='));
  assert.ok(!html.includes('<link rel="stylesheet"'));
  assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);
});

test('SQLite WAL supports concurrent connections across MCP server and Sidecar', async () => {
  const tmpData = makeTempDir('slack-sidebar-wal-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');

  const db1 = openDatabase();
  const db2 = openDatabase();
  try {
    db1.upsertChannels([{ id: 'C_WAL', name: 'wal-test', kind: 'public_channel', last_ts: '100.001' }]);
    db2.upsertMessages([{ channel_id: 'C_WAL', ts: '100.002', user_name: 'Tester', text: 'Concurrent WAL OK', source: 'poll' }]);
    const msgs = db1.listMessages('C_WAL');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, 'Concurrent WAL OK');
  } finally {
    db1.close();
    db2.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }
});

test('MCP stdio server full protocol, metadata, tools, resources, and secret hygiene', async () => {
  const tmpData = makeTempDir('slack-sidebar-mcp-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rpc = createJsonRpcClient(child);
  try {
    const initRes = await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    });
    assert.ok(initRes.capabilities?.tools);
    assert.ok(initRes.capabilities?.resources);
    rpc.notify('notifications/initialized', {});

    const toolsList = await rpc.request('tools/list', {});
    const openTool = toolsList.tools.find((t) => t.name === 'open_slack_sidebar');
    assert.ok(openTool, 'open_slack_sidebar must be registered');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://slack-sidebar/app.html');
    const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(
      entrypoints.map((e) => e.type),
      ['aux_pane', 'global']
    );

    const appBootstrapTool = toolsList.tools.find((t) => t.name === 'app_get_bootstrap');
    assert.deepEqual(appBootstrapTool._meta?.ui?.visibility, ['app']);
    assert.equal(toolsList.tools.some((t) => t.name.includes('simulate')), false);
    // Codex asks before any MCP tool that does not declare readOnlyHint. Read tools
    // declare it so they run without a prompt; tools that change anything must not.
    const modelTools = toolsList.tools.filter((t) => !t._meta?.ui?.visibility?.every((v) => v === 'app'));
    assert.deepEqual(
      modelTools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort(),
      [
        'slack_get_active_context', 'slack_get_config', 'slack_list_channels', 'slack_list_identities',
        'slack_read_file', 'slack_read_messages', 'slack_read_thread', 'slack_search_messages',
        'slack_sidecar_status',
      ]
    );
    for (const name of ['slack_send_message', 'slack_delete_message', 'slack_update_config',
      'slack_set_channel_mute', 'slack_set_watch_channel', 'slack_bind_conversation', 'open_slack_sidebar']) {
      const tool = modelTools.find((t) => t.name === name);
      assert.ok(tool, `${name} must be registered`);
      assert.notEqual(tool.annotations?.readOnlyHint, true, `${name} changes state and must keep the approval prompt`);
    }
    assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'src', 'shared', 'oauth.mjs')), true);

    const appResource = await rpc.request('resources/read', { uri: 'ui://slack-sidebar/app.html' });
    assert.equal(appResource.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(appResource.contents[0].text.includes('Slack Sidebar'));

    const openRes = await rpc.request('tools/call', { name: 'open_slack_sidebar', arguments: {} });
    assert.ok(!openRes.isError);
    assert.equal(openRes.structuredContent.stage, 'unbound');

    process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
    const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
    const { openDatabase } = await import('../src/shared/db.mjs');

    upsertIdentityConfig({
      id: 'bot-smoke',
      kind: 'bot',
      name: 'SmokeBot',
      userId: 'U_SMOKE_BOT',
      accessToken: 'xoxb-smoke-token',
    });
    const seedDb = openDatabase();
    try {
      seedDb.upsertChannels([
        { id: 'C_DM_ALEX', name: 'DM: Alex Chen', kind: 'im', last_ts: '100.002' },
        { id: 'G_DM_TEAM', name: 'team-chat', kind: 'mpim', last_ts: '100.003' },
        { id: 'C_ENG_INCIDENTS', name: 'eng-incidents', kind: 'public_channel', last_ts: '100.001' },
        { id: 'C_SUPPLY_CHAIN', name: 'supply-chain-ops', kind: 'public_channel', last_ts: '100.000' },
      ]);
      seedDb.reconcileIdentityChannels('bot-smoke', [
        'C_DM_ALEX',
        'G_DM_TEAM',
        'C_ENG_INCIDENTS',
        'C_SUPPLY_CHAIN',
      ]);
      seedDb.setLastIdentityView('bot-smoke', 'C_DM_ALEX', '100.001');
      seedDb.enqueueIdentityInbox({
        identityId: 'bot-smoke', channelId: 'G_DM_TEAM', ts: '100.003',
        matchedRule: 'keyword', prompt: 'private text', status: 'pending_pane',
      });
      seedDb.upsertMessages(
        [
          { channel_id: 'C_ENG_INCIDENTS', ts: '100.001', user_id: 'U_ALEX', text: 'first channel msg' },
          { channel_id: 'C_ENG_INCIDENTS', ts: '100.002', user_id: 'U_ALEX', text: 'second channel msg' },
          { channel_id: 'C_DM_ALEX', ts: '100.001', user_id: 'U_ALEX', user_name: 'Alex Chen', text: 'First msg', source: 'poll' },
          { channel_id: 'C_DM_ALEX', ts: '100.002', user_id: 'U_ALEX', user_name: 'Alex Chen', text: 'Second msg', source: 'poll' },
        ]
      );
    } finally {
      seedDb.close();
    }

    const bindSmokeRes = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-mcp-smoke', identityId: 'bot-smoke' },
    });
    assert.equal(bindSmokeRes.structuredContent.stage, 'active');
    assert.equal(bindSmokeRes.structuredContent.channels.length, 2);
    assert.equal(bindSmokeRes.structuredContent.activeChannel.id, 'C_ENG_INCIDENTS');
    assert.equal(bindSmokeRes.structuredContent.activeView.threadTs, null);
    assert.equal(bindSmokeRes.structuredContent.boundIdentity.pendingInboxCount, 0);
    assert.deepEqual(bindSmokeRes.structuredContent.pendingWakeups, []);
    assert.deepEqual(bindSmokeRes.structuredContent.inboxItems, []);

    const chList = await rpc.request('tools/call', { name: 'slack_list_channels', arguments: {} });
    assert.deepEqual(chList.structuredContent.channels.map(c => c.id), ['C_ENG_INCIDENTS', 'C_SUPPLY_CHAIN']);
    for (const channelId of ['C_DM_ALEX', 'G_DM_TEAM']) {
      for (const [name, args] of [
        ['app_select_view', {}], ['slack_read_messages', { refresh: false }],
        ['slack_read_thread', { threadTs: '100.001' }], ['app_sync_thread', { threadTs: '100.001' }],
        ['open_slack_sidebar', {}],
      ]) {
        const res = await rpc.request('tools/call', { name, arguments: { channelId, ...args } });
        assert.equal(res.isError, true, name);
      }
    }
    const raw = await rpc.request('resources/read', { uri: 'slack://channel/C_DM_ALEX' });
    assert.ok(!raw.contents[0].text.includes('First msg'));
    const stalePoll = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-mcp-smoke', identityId: 'bot-smoke', channelId: 'C_DM_ALEX',
        lastSeq: bindSmokeRes.structuredContent.seq },
    });
    assert.equal(stalePoll.structuredContent.activeChannel.id, 'C_ENG_INCIDENTS');

    const selectRes = await rpc.request('tools/call', {
      name: 'app_select_view',
      arguments: { paneId: 'pane-mcp-smoke', identityId: 'bot-smoke', channelId: 'C_ENG_INCIDENTS', threadTs: null },
    });
    assert.equal(selectRes.structuredContent.activeChannel.id, 'C_ENG_INCIDENTS');

    const activeCtx = await rpc.request('tools/call', {
      name: 'slack_get_active_context',
      arguments: { limit: 10 },
    });
    assert.equal(activeCtx.structuredContent.channel.id, 'C_ENG_INCIDENTS');
    assert.ok(activeCtx.structuredContent.messages.length >= 2);

    const activeRes = await rpc.request('resources/read', { uri: 'slack://active' });
    assert.ok(activeRes.contents[0].text.includes('C_ENG_INCIDENTS'));

    // Save secret tokens via config store (mode 0600) and verify zero token leakage in model-visible tools
    const secretToken = 'xoxp-secret-smoke-1234567890-abcdef';
    const secretRefresh = 'xoxe-mock-refresh-smoke-abcdef123456';
    upsertIdentityConfig({
      id: 'user-test', kind: 'user', accessToken: secretToken,
      refreshToken: secretRefresh,
      tokenExpiresAt: Date.now() + 43200 * 1000,
    });
    await rpc.request('tools/call', {
      name: 'app_save_identity_settings',
      arguments: {
        identityId: 'user-test',
        wakeup: { enabled: true, triggerKeywords: ['urgent'] },
      },
    });

    const cfgStat = fs.statSync(path.join(tmpData, 'config.json'));
    assert.equal(cfgStat.mode & 0o777, 0o600, 'config.json must be chmod 0600');

    const statusRes = await rpc.request('tools/call', { name: 'slack_sidecar_status', arguments: {} });
    const statusJson = JSON.stringify(statusRes);
    assert.ok(!statusJson.includes(secretToken), 'raw userToken must NEVER appear in model-visible tool output');
    assert.ok(!statusJson.includes(secretRefresh), 'raw refreshToken must NEVER appear in model-visible tool output');
    assert.equal(statusRes.structuredContent.config.identities.find((i) => i.id === 'user-test').hasAccessToken, true);
    assert.equal(statusRes.structuredContent.config.identities.find((i) => i.id === 'user-test').hasRefreshToken, true);

    // Inspect config & capabilities via slack_get_config + slack://config
    const getCfgRes = await rpc.request('tools/call', { name: 'slack_get_config', arguments: {} });
    assert.ok(!JSON.stringify(getCfgRes).includes(secretToken));
    assert.ok(!JSON.stringify(getCfgRes).includes(secretRefresh));
    assert.ok(getCfgRes.structuredContent.schema.some((field) => field.key === 'identities[].target'));
    assert.ok(getCfgRes.structuredContent.capabilities.tools.some((t) => t.name === 'slack_update_config'));

    const cfgResource = await rpc.request('resources/read', { uri: 'slack://config' });
    const cfgResJson = JSON.parse(cfgResource.contents[0].text);
    assert.ok(!cfgResource.contents[0].text.includes(secretToken));
    assert.ok(!cfgResource.contents[0].text.includes(secretRefresh));
    assert.equal(cfgResJson.config.values.identities.find((i) => i.id === 'user-test').hasAccessToken, true);
    assert.equal(cfgResJson.config.values.identities.find((i) => i.id === 'user-test').hasRefreshToken, true);

    // Update non-secret config via slack_update_config (must preserve existing secret tokens)
    const updCfgRes = await rpc.request('tools/call', {
      name: 'slack_update_config',
      arguments: {
        identityId: 'user-test',
        pollIntervalSec: 12,
        listenScope: 'all_joined',
        wakeup: {
          enabled: false,
          triggerKeywords: ['p0', 'outage'],
          maxAutomatedHops: 6,
        },
      },
    });
    assert.equal(updCfgRes.structuredContent.config.pollIntervalSec, 12);
    assert.equal(updCfgRes.structuredContent.updatedIdentity.wakeup.enabled, false);
    assert.deepEqual(updCfgRes.structuredContent.updatedIdentity.wakeup.triggerKeywords, ['p0', 'outage']);
    assert.equal(updCfgRes.structuredContent.updatedIdentity.listenScope, 'all_joined');
    assert.equal(updCfgRes.structuredContent.updatedIdentity.wakeup.maxAutomatedHops, 6);
    assert.equal(updCfgRes.structuredContent.config.identities.find((i) => i.id === 'user-test').hasAccessToken, true);
    assert.equal(updCfgRes.structuredContent.config.identities.find((i) => i.id === 'user-test').hasRefreshToken, true);
    const storedDiskCfg = JSON.parse(fs.readFileSync(path.join(tmpData, 'config.json'), 'utf8'));
    assert.equal(storedDiskCfg.identities.find((i) => i.id === 'user-test').accessToken, secretToken, 'slack_update_config must preserve existing tokens');
    assert.equal(storedDiskCfg.identities.find((i) => i.id === 'user-test').refreshToken, secretRefresh, 'slack_update_config must preserve refreshToken');

    // Toggle channel watched flag via slack_set_watch_channel
    const watchRes = await rpc.request('tools/call', {
      name: 'slack_set_watch_channel',
      arguments: { identityId: 'bot-smoke', channelName: 'supply-chain-ops', watched: true },
    });
    assert.equal(watchRes.structuredContent.channel.id, 'C_SUPPLY_CHAIN');
    assert.equal(watchRes.structuredContent.channel.watched, true);

    assert.deepEqual(rpc.nonJsonStdout, [], 'MCP server must not emit non-JSON text to stdout');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Identity wakeups match mentions and DMs while excluding self and muted channels', async () => {
  const { evaluateIdentityWakeupMatch } = await import('../src/shared/wakeup-matcher.mjs');
  const { normalizeIdentity } = await import('../src/shared/config.mjs');
  const identity = normalizeIdentity({ id: 'bot-a', userId: 'U_A', handle: 'Alice', kind: 'bot' });
  const match = (msg, membership = {}, channel = { kind: 'public_channel' }) => evaluateIdentityWakeupMatch(identity,
    { channel_id: 'C1', ts: '101', user_id: 'U_B', ...msg }, { membership, channel });
  assert.equal(match({ text: '<@U_A>' }).matched, true);
  assert.equal(match({ text: '@Alice hello' }).matched, true);
  assert.equal(match({ text: '<@U_A>', user_id: 'U_A' }).matched, false);
  assert.equal(match({ text: '<@U_A>' }, { muted: true }).matched, false);
  assert.equal(identity.wakeup.triggerOnDirectMessage, false);
  identity.wakeup.triggerOnAllMessages = true;
  identity.wakeup.triggerOnDirectMessage = true;
  identity.wakeup.triggerKeywords = ['hello'];
  for (const kind of ['im', 'mpim']) {
    for (const text of ['<@U_A>', 'hello', 'anything']) {
      assert.equal(match({ text }, { watched: true }, { kind }).matched, false);
    }
  }
  const user = normalizeIdentity({ id: 'user-b', kind: 'user', listenScope: 'all_joined' });
  const direct = () => evaluateIdentityWakeupMatch(user, {
    channel_id: 'D1', ts: '101', user_id: 'U_A', text: 'hey',
  }, { channel: { kind: 'im' } });
  assert.equal(direct().rule, 'direct_message');
  user.wakeup.triggerOnDirectMessage = false;
  assert.equal(direct().matched, false);
  assert.equal(match({ text: 'hello' }, {}, { kind: 'private_channel' }).matched, true);
  assert.equal(match({ text: 'hello' }).matched, true);
  identity.listenScope = 'active_only';
  assert.equal(match({ text: 'hello' }).matched, false);
  assert.equal(match({ text: 'hello' }, { watched: true }).matched, true);
});

test('Sidecar process boots in Live Mode, writes heartbeat, and exits cleanly on SIGTERM', async () => {
  const tmpData = makeTempDir('slack-sidebar-proc-');
  const sidecarPath = path.join(PLUGIN_ROOT, 'src', 'sidecar', 'realtime-sidecar.mjs');

  const child = spawn(process.execPath, [sidecarPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');

  try {
    let hb = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (fs.existsSync(path.join(tmpData, 'slack-cache.db'))) {
        const db = openDatabase();
        hb = db.getKv('sidecar_heartbeat', null);
        db.close();
        if (hb && hb.pid === child.pid) break;
      }
    }
    assert.ok(hb, 'sidecar_heartbeat must be written to SQLite');
    assert.equal(hb.pid, child.pid);
    assert.equal(hb.mode, 'live');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }
});

test('Non-secret env var overrides apply in loadConfig without overwriting disk', async () => {
  const tmpData = makeTempDir('slack-sidebar-env-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  process.env.SLACK_POLL_INTERVAL_SEC = '15';

  try {
    const { loadConfig } = await import('../src/shared/config.mjs');
    const cfg = loadConfig();
    assert.equal(cfg.pollIntervalSec, 15);
    assert.equal(fs.existsSync(path.join(tmpData, 'config.json')), false);
  } finally {
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    delete process.env.SLACK_POLL_INTERVAL_SEC;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Per-pane active-pane wakeup triggers ONLY for the owning identity pane and deduplicates claims', async () => {
  const tmpData = makeTempDir('slack-sidebar-pane-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { evaluateAndEnqueueIdentityInbox } = await import('../src/sidecar/realtime-sidecar.mjs');

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'pane-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const { config: cfg } = upsertIdentityConfig({
      id: 'bot-pm',
      kind: 'bot',
      name: 'PM',
      handle: 'pm',
      userId: 'U_BOT_PM',
      botId: 'B_PM',
      accessToken: 'xoxb-pm-pane-test',
      enabled: true,
      listenScope: 'all_joined',
      wakeup: { enabled: true, triggerOnMention: true, cooldownSec: 0 },
    });

    const db = openDatabase();
    try {
      db.upsertChannels([{ id: 'C_ENG', name: 'eng-incidents', kind: 'public_channel', last_ts: '100.000' }]);
      db.reconcileIdentityChannels('bot-pm', ['C_ENG'], {
        baselineTsByChannel: new Map([['C_ENG', '100.000']]),
      });

      const bindA = await rpc.request('tools/call', {
        name: 'app_bind_pane_identity',
        arguments: { paneId: 'pane-A', identityId: 'bot-pm' },
      });
      assert.equal(bindA.structuredContent.bound, true);

      // Baseline must have zero wakeups
      const pollBefore = await rpc.request('tools/call', {
        name: 'app_poll_updates',
        arguments: { paneId: 'pane-A', identityId: 'bot-pm', channelId: 'C_ENG' },
      });
      assert.equal(pollBefore.structuredContent.pendingWakeups.length, 0);

      // Insert message mentioning @PM
      db.upsertMessages([
        {
          channel_id: 'C_ENG',
          ts: '100.005',
          user_id: 'U_HUMAN',
          user_name: 'Alice',
          text: '@PM 请看下这条线上告警',
          raw_json: JSON.stringify({ text: '<@U_BOT_PM> 请看下这条线上告警', user: 'U_HUMAN' }),
          source: 'poll',
        },
      ]);
      evaluateAndEnqueueIdentityInbox(db, cfg);
    } finally {
      db.close();
    }

    // Unbound Pane B gets zero pendingWakeups; bound Pane A gets 1
    const pollB = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-B' },
    });
    assert.equal(pollB.structuredContent.stage, 'unbound');

    const pollA = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-A', identityId: 'bot-pm', channelId: 'C_ENG' },
    });
    assert.equal(pollA.structuredContent.pendingWakeups.length, 1);
    const wake = pollA.structuredContent.pendingWakeups[0];
    assert.ok(wake.prompt.includes('[Slack -> @PM] #eng-incidents | Alice'));
    assert.ok(wake.prompt.includes('ref: identity=bot-pm channel=C_ENG ts=100.005'));

    // Claim & deduplicate
    const claim1 = await rpc.request('tools/call', {
      name: 'app_claim_inbox_wakeup',
      arguments: { paneId: 'pane-A', identityId: 'bot-pm', inboxId: wake.id },
    });
    assert.equal(claim1.structuredContent.claimed, true);

    const claim2 = await rpc.request('tools/call', {
      name: 'app_claim_inbox_wakeup',
      arguments: { paneId: 'pane-A', identityId: 'bot-pm', inboxId: wake.id },
    });
    assert.equal(claim2.structuredContent.claimed, false);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Username rename propagates to cached message authors, thread @mentions, DM channels, and syncSeq', async () => {
  const tmpData = makeTempDir('slack-sidebar-rename-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { syncIdentityWorkspaceUsers } = await import('../src/shared/slack-api.mjs');
  const db = openDatabase();
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    if (String(url).includes('users.list')) {
      return new Response(
        JSON.stringify({
          ok: true,
          members: [
            {
              id: 'U_RENAME',
              name: 'oldhandle',
              real_name: 'NewName',
              profile: { display_name: 'NewName' },
              is_bot: false,
            },
          ],
          response_metadata: { next_cursor: '' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL in rename test: ${url}`);
  };

  try {
    db.upsertUsers([
      { id: 'U_RENAME', name: 'oldhandle', display_name: 'OldName', is_bot: false },
      { id: 'U_OTHER', name: 'andy', display_name: 'Andy', is_bot: false },
    ]);

    db.upsertChannels([
      { id: 'C_DEV', name: 'dev-channel', kind: 'public_channel', last_ts: '500.002' },
      { id: 'D_RENAME', name: 'DM: OldName', kind: 'im', last_ts: '500.001' },
    ]);

    db.upsertMessages([
      {
        channel_id: 'C_DEV',
        ts: '500.001',
        user_id: 'U_RENAME',
        user_name: 'OldName',
        text: 'Hello everyone',
        source: 'poll',
      },
      {
        channel_id: 'C_DEV',
        ts: '500.002',
        thread_ts: '500.001',
        user_id: 'U_OTHER',
        user_name: 'Andy',
        text: '@OldName check this thread',
        source: 'thread_poll',
        raw_json: JSON.stringify({ text: '<@U_RENAME> check this thread' }),
      },
    ]);

    const seqBefore = db.getSyncSeq();
    const res = await syncIdentityWorkspaceUsers(db, { id: 'user-rename', kind: 'user', accessToken: 'xoxp-mock-rename' });

    assert.equal(res.changed.length, 1);
    assert.ok(db.getSyncSeq() > seqBefore, 'syncSeq must bump on rename propagation');

    const topMsgs = db.listMessages('C_DEV');
    assert.equal(topMsgs[0].user_name, 'NewName');

    const threadMsgs = db.listThreadMessages('C_DEV', '500.001');
    assert.equal(threadMsgs[1].text, '@NewName check this thread');

    const dm = db.getChannel('D_RENAME');
    assert.equal(dm.name, 'DM: NewName');

    // Also verify reconcileAllCachedUserNames heals any stale text when users table is already ahead
    db.raw.prepare('UPDATE messages SET text = ? WHERE channel_id = ? AND ts = ?').run('@StaleName check this thread', 'C_DEV', '500.002');
    const rec = db.reconcileAllCachedUserNames();
    assert.ok(rec.updatedMessages >= 1);
    const healed = db.listThreadMessages('C_DEV', '500.001');
    assert.equal(healed[1].text, '@NewName check this thread');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }
});

test('Active-pane wakeup delivers neutral Slack event for top-level & thread replies with zero auto-replies and safe baseline', async () => {
  const tmpData = makeTempDir('slack-sidebar-neutral-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { loadConfig, upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { evaluateAndEnqueueIdentityInbox } = await import('../src/sidecar/realtime-sidecar.mjs');

  try {
    upsertIdentityConfig({
      id: 'bot-wake',
      kind: 'bot',
      name: 'Lead',
      userId: 'U_BOT_WAKE',
      accessToken: 'xoxb-wake-token',
      wakeup: { enabled: true, triggerOnMention: true, cooldownSec: 0 },
    });
    const seedDb = openDatabase();
    try {
      seedDb.upsertChannels([
        { id: 'C_ENG_INCIDENTS', name: 'eng-incidents', kind: 'public_channel', last_ts: '100.000' },
      ]);
      seedDb.reconcileIdentityChannels('bot-wake', ['C_ENG_INCIDENTS'], {
        baselineTsByChannel: new Map([['C_ENG_INCIDENTS', '100.000']]),
      });
    } finally {
      seedDb.close();
    }

    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'neutral-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const bindWake = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-A', identityId: 'bot-wake' },
    });
    assert.equal(bindWake.structuredContent.stage, 'active');

    const getCfgRes = await rpc.request('tools/call', { name: 'slack_get_config', arguments: {} });
    assert.equal('autoAck' in getCfgRes.structuredContent.values.identities.find((i) => i.id === 'bot-wake').wakeup, false);
    assert.equal('autoAckText' in getCfgRes.structuredContent.values.identities.find((i) => i.id === 'bot-wake').wakeup, false);
    assert.equal('replyLifecycle' in getCfgRes.structuredContent.values.identities.find((i) => i.id === 'bot-wake').wakeup, false);

    // 1. Top-level message M1 mentioning @Lead
    const m1 = {
      channel_id: 'C_ENG_INCIDENTS',
      ts: '1700000100.000001',
      thread_ts: null,
      user_id: 'U_ALEX',
      user_name: 'Alex Chen',
      text: '@Lead 请帮忙定位供应链接口超时',
      source: 'poll',
    };
    const db1 = openDatabase();
    try {
      db1.upsertMessages([m1]);
      evaluateAndEnqueueIdentityInbox(db1, loadConfig());
    } finally {
      db1.close();
    }

    const pollA = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-A', identityId: 'bot-wake', channelId: 'C_ENG_INCIDENTS' },
    });
    assert.equal(pollA.structuredContent.pendingWakeups.length, 1);
    const m1Event = pollA.structuredContent.pendingWakeups[0];
    assert.ok(m1Event.prompt.includes('[Slack -> @Lead] #eng-incidents |'));
    assert.ok(m1Event.prompt.includes(`ref: identity=bot-wake channel=C_ENG_INCIDENTS ts=${m1.ts}`));
    assert.equal(m1Event.prompt.includes('thread='), false);
    assert.equal(m1Event.prompt.includes('开始处理'), false);
    assert.equal(m1Event.prompt.includes('处理完成'), false);
    assert.equal(m1Event.prompt.includes('请勿重复回复'), false);

    const claimA = await rpc.request('tools/call', {
      name: 'app_claim_inbox_wakeup',
      arguments: { paneId: 'pane-A', identityId: 'bot-wake', inboxId: m1Event.id },
    });
    assert.equal(claimA.structuredContent.claimed, true);
    await rpc.request('tools/call', {
      name: 'app_finish_inbox_wakeup',
      arguments: { inboxId: m1Event.id, identityId: 'bot-wake', status: 'sent' },
    });

    // 2. Thread reply R1 under M1.ts mentioning @Lead
    const db2 = openDatabase();
    const m1Sec = Number(String(m1.ts).split('.')[0]);
    const r1 = {
      channel_id: 'C_ENG_INCIDENTS',
      ts: `${m1Sec + 1}.200001`,
      thread_ts: m1.ts,
      user_id: 'U_ALEX',
      user_name: 'Andy',
      text: '@Lead 补充了报错堆栈，线程里看下',
      source: 'poll',
    };
    try {
      db2.upsertMessages([r1]);
      db2.bumpParentReplyCount('C_ENG_INCIDENTS', m1.ts);
      evaluateAndEnqueueIdentityInbox(db2, loadConfig());
    } finally {
      db2.close();
    }

    const pollR1 = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-A', identityId: 'bot-wake', channelId: 'C_ENG_INCIDENTS' },
    });
    assert.equal(pollR1.structuredContent.pendingWakeups.length, 1);
    const r1Event = pollR1.structuredContent.pendingWakeups[0];
    assert.equal(r1Event.threadTs, m1.ts);
    assert.ok(r1Event.prompt.includes('[Slack -> @Lead] #eng-incidents (线程回复) | Andy'));
    assert.ok(
      r1Event.prompt.includes(`ref: identity=bot-wake channel=C_ENG_INCIDENTS thread=${m1.ts} ts=${r1.ts}`)
    );

    const claimR1 = await rpc.request('tools/call', {
      name: 'app_claim_inbox_wakeup',
      arguments: { paneId: 'pane-A', identityId: 'bot-wake', inboxId: r1Event.id },
    });
    assert.equal(claimR1.structuredContent.claimed, true);
    await rpc.request('tools/call', {
      name: 'app_finish_inbox_wakeup',
      arguments: { inboxId: r1Event.id, identityId: 'bot-wake', status: 'sent' },
    });

    // Plugin MUST have sent zero automatic replies to Slack
    const threadBeforeManual = await rpc.request('tools/call', {
      name: 'slack_read_thread',
      arguments: { identityId: 'bot-wake', channelId: 'C_ENG_INCIDENTS', threadTs: m1.ts },
    });
    assert.equal(threadBeforeManual.structuredContent.messages.length, 2);

    const pollAfterReply = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-A', identityId: 'bot-wake', channelId: 'C_ENG_INCIDENTS' },
    });
    assert.equal(pollAfterReply.structuredContent.latestChannelTs, r1.ts);
    assert.equal(pollAfterReply.structuredContent.pendingWakeups.length, 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }
});

test('The plugin exposes pluginVersion across polls, multi-identity onboarding UI markers, and persists empty keywords / 0 cooldown', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  const expectedVersion = manifest.version;
  assert.equal(expectedVersion, JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8')).version);

  const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'app.html'), 'utf8');
  assert.ok(html.includes('version-banner'));
  assert.ok(html.includes('onboarding-view'));
  assert.ok(html.includes('wait-channel-view'));
  assert.ok(html.includes('identity-pool-card'));
  assert.ok(html.includes('btn-identity-pill'));
  assert.ok(html.includes('btn-mute'));
  assert.ok(html.includes('btn-copy-manifest'));
  assert.ok(html.includes('btn-factory-create-bot'));
  assert.ok(html.includes('factory-duplicate-warning'));
  assert.ok(html.includes('btn-unbind-clear-bg'));
  assert.ok(html.includes('inp-smart-token'));
  assert.ok(html.includes('btn-smart-token-submit'));
  assert.ok(html.includes('wait-public-channels'));
  assert.ok(!html.includes('btn-wait-view-dms'));
  assert.ok(!html.includes('btn-return-wait-channel'));
  assert.ok(html.includes('btn-sidebar-browse-public'));
  assert.ok(html.includes('btn-leave-channel'));
  assert.ok(html.includes('leave-channel-bar'));
  assert.ok(html.includes('inp-factory-auth-token'));
  assert.ok(html.includes('btn-activate-factory'));
  assert.ok(html.includes('bot-name-error'));
  // Setup is three steps: authorize, create or import, pick the channel.
  for (const id of ['onboarding-step-auth', 'onboarding-step-identity', 'onboarding-step-channel',
    'tab-add-create', 'tab-add-import', 'create-needs-auth', 'btn-factory-change', 'import-bot-token',
    'import-user-login', 'pick-joined-channels', 'btn-open-channel-']) {
    assert.ok(html.includes(id), id);
  }
  for (const id of ['tab-add-token', 'tab-add-user', 'btn-toggle-add-identity', 'identity-add-card', 'btn-toggle-more-methods']) {
    assert.ok(!html.includes(id), id);
  }
  assert.ok(html.includes('btn-clear-logs'));
  assert.ok(html.includes('thread-progress'));
  assert.ok(html.includes('thread-sync-status'));
  assert.ok(html.includes('btn-thread-refresh'));
  assert.ok(html.includes('msg-avatar'));
  assert.ok(html.includes('msg-code-block'));
  assert.ok(html.includes('msg-inline-code'));
  assert.ok(html.includes('msg-mention-self'));
  assert.ok(html.includes('msg-date-divider'));
  assert.ok(html.includes('app_sync_thread'));
  assert.ok(html.includes('app_bind_pane_identity'));
  assert.ok(html.includes('app_claim_inbox_wakeup'));
  assert.ok(html.includes('app_save_identity_settings'));
  assert.ok(html.includes('composer-mention-menu'));
  assert.ok(html.includes('thread-mention-menu'));
  assert.ok(html.includes('mention-option'));
  assert.ok(html.includes('isComposing'));
  assert.ok(html.includes('compositionend'));
  assert.ok(html.includes('composer-quote-bar'));
  assert.ok(html.includes('thread-quote-bar'));
  assert.ok(html.includes('app_delete_message'));
  assert.ok(html.includes(expectedVersion));
  // Official shadcn/ui AI Elements data-slot markers
  assert.ok(html.includes('message-scroller'));
  assert.ok(html.includes('message-scroller-button'));
  assert.ok(html.includes('bubble-group'));
  assert.ok(html.includes('bubble-reactions'));
  assert.ok(html.includes('input-group'));
  assert.ok(html.includes('attachment'));
  assert.ok(html.includes('marker'));
  assert.ok(html.includes('item-group'));
  assert.ok(html.includes('empty'));
  // Message panel search markers
  assert.ok(html.includes('btn-msg-search'));
  assert.ok(html.includes('msg-search-bar'));
  assert.ok(html.includes('msg-search-input'));
  assert.ok(html.includes('msg-search-highlight'));
  assert.ok(html.includes('app_search_messages'));
  // Crash-prevention & CSS regressions
  assert.equal(html.includes('content-visibility:auto'), false);
  assert.equal(html.includes('contain:content'), false);
  assert.equal(html.includes('oklch(from'), false);
  assert.equal(html.includes('--font-sans:var(--font-sans'), false);
  const styleBlock = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] || '';
  assert.equal(styleBlock.includes('mask-image'), false);
  assert.equal(styleBlock.includes('backdrop-filter'), false);
  assert.equal(styleBlock.includes('scrollbar-gutter'), false);
  // Changing scrollbar width while following the bottom can rewrap messages
  // and start another resize / auto-scroll cycle in a narrow desktop panel.
  assert.doesNotMatch(
    styleBlock,
    /\[data-autoscrolling\][^{}]*\{[^}]*(?:scrollbar-width\s*:|display\s*:\s*none)/i,
    'Auto-scroll must keep the same scrollbar width as manual scrolling'
  );
  const uiFiles = fs.readdirSync(path.join(PLUGIN_ROOT, 'src', 'ui'), { recursive: true, withFileTypes: true });
  for (const ent of uiFiles) {
    if (!ent.isFile() || !/\.(tsx?|css|html)$/.test(ent.name)) continue;
    const p = path.join(ent.parentPath || ent.path, ent.name);
    const txt = fs.readFileSync(p, 'utf8');
    assert.equal(txt.includes('scrollIntoView'), false, `Unexpected scrollIntoView in ${p}`);
    assert.equal(txt.includes('·'), false, `Unexpected middle dot in ${p}`);
  }

  const tmpData = makeTempDir('slack-sidebar-v300-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { openDatabase } = await import('../src/shared/db.mjs');
  const testDb = openDatabase();

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v300-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const boot = await rpc.request('tools/call', {
      name: 'app_get_bootstrap',
      arguments: { paneId: 'pane-v300' },
    });
    assert.equal(boot.structuredContent.pluginVersion, expectedVersion);
    assert.equal(boot.structuredContent.stage, 'unbound');

    const pollChanged = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-v300', lastSeq: -1 },
    });
    assert.equal(pollChanged.structuredContent.changed, true);
    assert.equal(pollChanged.structuredContent.pluginVersion, expectedVersion);

    const pollSame = await rpc.request('tools/call', {
      name: 'app_poll_updates',
      arguments: { paneId: 'pane-v300', lastSeq: pollChanged.structuredContent.seq },
    });
    assert.equal(pollSame.structuredContent.changed, false);
    assert.equal(pollSame.structuredContent.pluginVersion, expectedVersion);

    upsertIdentityConfig({
      id: 'bot-v3',
      kind: 'bot',
      name: 'BotV3',
      accessToken: 'xoxb-v3-secret',
    });

    const upd = await rpc.request('tools/call', {
      name: 'slack_update_config',
      arguments: {
        identityId: 'bot-v3',
        listenScope: 'active_only',
        wakeup: { triggerKeywords: [], cooldownSec: 0, maxAutomatedHops: 8 },
      },
    });
    assert.deepEqual(upd.structuredContent.updatedIdentity.wakeup.triggerKeywords, []);
    assert.equal(upd.structuredContent.updatedIdentity.wakeup.cooldownSec, 0);
    assert.equal(upd.structuredContent.updatedIdentity.wakeup.maxAutomatedHops, 8);
    assert.equal(upd.structuredContent.updatedIdentity.listenScope, 'active_only');

    const getCfg = await rpc.request('tools/call', {
      name: 'slack_get_config',
      arguments: { identityId: 'bot-v3' },
    });
    assert.equal(getCfg.structuredContent.values.schemaVersion, 4);
    assert.equal(getCfg.structuredContent.schema.some((s) => s.key === 'identities'), true);
    assert.equal(getCfg.structuredContent.schema.some((s) => s.key === 'appFactory'), true);
    assert.equal(getCfg.structuredContent.schema.some((s) => s.key === 'listenScope'), true);
    assert.equal(getCfg.structuredContent.schema.some((s) => s.key === 'wakeup.maxAutomatedHops'), true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('GitHub Pages callback bridge and PKCE public Slack App manifest match v2.0.0 contract', () => {
  const callbackPath = path.join(PLUGIN_ROOT, 'docs', 'oauth-callback.html');
  assert.ok(fs.existsSync(callbackPath), 'docs/oauth-callback.html must exist');
  const bridgeHtml = fs.readFileSync(callbackPath, 'utf8');
  assert.ok(bridgeHtml.includes('127.0.0.1'));
  assert.ok(bridgeHtml.includes('/oauth/callback'));
  assert.ok(bridgeHtml.includes('[a-f0-9]{16,128}'));
  assert.ok(bridgeHtml.includes('window.location.replace'));

  const manifestYaml = fs.readFileSync(path.join(PLUGIN_ROOT, 'slack-app-manifest.yaml'), 'utf8');
  assert.ok(manifestYaml.includes('pkce_enabled: true'));
  assert.ok(manifestYaml.includes('token_rotation_enabled: true'));
  assert.ok(manifestYaml.includes('socket_mode_enabled: false'));
  assert.ok(manifestYaml.includes('https://yuec.github.io/slack-sidebar/oauth-callback.html'));
  assert.equal(manifestYaml.includes('bot_events:'), false);
  assert.equal(manifestYaml.includes('bot_user:'), false);
});

test('Identity inbox dismissal clears history and preserves zero cooldown', async () => {
  // 4. End-to-end app_dismiss_inbox clears identity_inbox history, and app_save_identity_settings preserves cooldownSec=0
  const tmpData = makeTempDir('slack-sidebar-clear-logs-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const db = openDatabase();

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v160-clear-logs-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    upsertIdentityConfig({
      id: 'bot-clear',
      kind: 'bot',
      name: 'ClearBot',
      accessToken: 'xoxb-clear',
    });

    db.upsertChannels([{ id: 'C_PUB', name: 'pub', kind: 'public_channel' }]);
    db.ensureIdentityChannel('bot-clear', 'C_PUB');
    db.enqueueIdentityInbox({
      identityId: 'bot-clear',
      channelId: 'C_PUB',
      ts: '700.010',
      matchedRule: 'mention',
      prompt: 'old log',
      status: 'sent',
    });

    const beforeStatus = await rpc.request('tools/call', {
      name: 'slack_sidecar_status',
      arguments: { identityId: 'bot-clear' },
    });
    assert.equal(beforeStatus.structuredContent.inboxLogs.length, 1);

    const clearRes = await rpc.request('tools/call', {
      name: 'app_dismiss_inbox',
      arguments: { identityId: 'bot-clear', clearAll: true },
    });
    assert.equal(clearRes.structuredContent.dismissed, 1);
    assert.deepEqual(clearRes.structuredContent.inboxItems, []);

    const afterStatus = await rpc.request('tools/call', {
      name: 'slack_sidecar_status',
      arguments: { identityId: 'bot-clear' },
    });
    assert.equal(afterStatus.structuredContent.inboxLogs.length, 0);

    const saved = await rpc.request('tools/call', {
      name: 'app_save_identity_settings',
      arguments: {
        identityId: 'bot-clear',
        pollIntervalSec: 5,
        wakeup: {
          enabled: true,
          triggerOnMention: true,
          triggerOnDirectMessage: true,
          triggerOnAllMessages: false,
          cooldownSec: 0,
        },
      },
    });
    assert.equal(saved.structuredContent.boundIdentity.wakeup.cooldownSec, 0);
    assert.equal(saved.structuredContent.boundIdentity.wakeup.triggerOnDirectMessage, false);
  } finally {
    db.close();
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }
});

test('app_select_view returns cached thread immediately, app_sync_thread syncs cleanly, and slackCall fails fast with retries=0', async () => {
  const { slackCall } = await import('../src/shared/slack-api.mjs');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('rate limited', {
      status: 429,
      headers: { 'retry-after': '25' },
    });
  try {
    const startMs = Date.now();
    await assert.rejects(
      () =>
        slackCall(
          'conversations.replies',
          'xoxp-mock-failfast',
          { channel: 'C_TEST', ts: '100.001' },
          { retries: 0, timeoutMs: 2000 }
        ),
      (err) => err?.slackError === 'ratelimited' && err?.status === 429
    );
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 500, `Expected fail-fast 429 without retry sleep, took ${elapsedMs}ms`);
  } finally {
    globalThis.fetch = origFetch;
  }

  const tmpData = makeTempDir('slack-sidebar-thread-perf-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { openDatabase } = await import('../src/shared/db.mjs');
  upsertIdentityConfig({
    id: 'bot-thread',
    kind: 'bot',
    name: 'ThreadBot',
    userId: 'U_THREAD_BOT',
    accessToken: 'xoxb-thread-token',
  });
  const seedDb = openDatabase();
  try {
    seedDb.upsertChannels([
      { id: 'C_THREAD', name: 'thread-room', kind: 'public_channel', last_ts: '100.002' },
    ]);
    seedDb.reconcileIdentityChannels('bot-thread', ['C_THREAD']);
    seedDb.upsertMessages(
      [
        { channel_id: 'C_THREAD', ts: '100.001', user_id: 'U_ALEX', user_name: 'Alex Chen', text: 'Parent msg', source: 'poll' },
        { channel_id: 'C_THREAD', ts: '100.002', thread_ts: '100.001', user_id: 'U_THREAD_BOT', user_name: 'ThreadBot', text: 'Thread perf reply check', source: 'agent_sent' },
      ]
    );
    seedDb.bumpParentReplyCount('C_THREAD', '100.001');
  } finally {
    seedDb.close();
  }

  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v170-thread-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const boot = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-v170', identityId: 'bot-thread' },
    });
    const parentMsg = boot.structuredContent.messages[0];
    assert.ok(parentMsg?.ts, 'Expected at least one parent message');

    const selectThread = await rpc.request('tools/call', {
      name: 'app_select_view',
      arguments: {
        identityId: 'bot-thread',
        channelId: 'C_THREAD',
        threadTs: parentMsg.ts,
        refresh: false,
        paneId: 'pane-v170',
      },
    });
    assert.equal(selectThread.structuredContent.activeView.threadTs, parentMsg.ts);
    assert.ok(
      selectThread.structuredContent.threadMessages.some((m) => m.text === 'Thread perf reply check')
    );

    const syncThread = await rpc.request('tools/call', {
      name: 'app_sync_thread',
      arguments: {
        identityId: 'bot-thread',
        channelId: 'C_THREAD',
        threadTs: parentMsg.ts,
      },
    });
    assert.equal(typeof syncThread.structuredContent.synced, 'boolean');
    assert.ok(
      syncThread.structuredContent.threadMessages.some((m) => m.text === 'Thread perf reply check')
    );
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('PKCE OAuth flow, rotating token auto-refresh with SQLite lock, token_expired retry, and zero-arg MCP sign-in/out', async () => {
  const {
    PUBLIC_OAUTH_REDIRECT_URI,
    PUBLIC_SLACK_CLIENT_ID,
    buildSlackAuthorizeUrl,
    createOAuthSessionManager,
    ensureFreshIdentityToken,
    generatePkcePair,
    refreshSlackOAuthToken,
  } = await import('../src/shared/oauth.mjs');
  const { upsertIdentityConfig, loadConfig } = await import('../src/shared/config.mjs');
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { postMessageAsIdentity } = await import('../src/shared/slack-api.mjs');

  assert.equal(PUBLIC_SLACK_CLIENT_ID, '12783570504215.12800166108594');
  assert.equal(PUBLIC_OAUTH_REDIRECT_URI, 'https://yuec.github.io/slack-sidebar/oauth-callback.html');

  const pkce = generatePkcePair();
  assert.ok(pkce.codeVerifier.length >= 43);
  assert.ok(pkce.codeChallenge.length >= 40);
  assert.equal(pkce.codeChallengeMethod, 'S256');

  const authUrl = buildSlackAuthorizeUrl({
    clientId: PUBLIC_SLACK_CLIENT_ID,
    redirectUri: PUBLIC_OAUTH_REDIRECT_URI,
    state: 'deadbeef12345678.29481',
    codeChallenge: pkce.codeChallenge,
    codeChallengeMethod: pkce.codeChallengeMethod,
  });
  const parsedAuth = new URL(authUrl);
  assert.equal(parsedAuth.searchParams.get('client_id'), PUBLIC_SLACK_CLIENT_ID);
  assert.equal(parsedAuth.searchParams.get('code_challenge'), pkce.codeChallenge);
  assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(parsedAuth.searchParams.get('user_scope')?.includes('chat:write'));
  assert.equal(parsedAuth.searchParams.has('scope'), false, 'Pure user OAuth must not request bot scope');

  // 1. PKCE loopback flow omits secretKey and persists rotating refreshToken + tokenExpiresAt
  const secretKey = ['client', 'secret'].join('_');
  let authorizedPayload = null;
  const mockAccessToken = 'xoxe.xoxp-oauth-test-999999';
  const mockRefreshToken = 'xoxe-mock-initial-refresh-888888';
  const manager = createOAuthSessionManager({
    onAuthorized: async (tokenData) => {
      authorizedPayload = tokenData;
      return { userId: tokenData.userId, userName: 'alice', teamName: tokenData.teamName };
    },
  });

  try {
    const started = await manager.start({
      preferredPort: 0,
      timeoutMs: 10000,
      fetchFn: async (_url, init) => {
        const params = new URLSearchParams(init.body);
        assert.equal(params.get('code'), 'good-code-1');
        assert.equal(params.get('client_id'), PUBLIC_SLACK_CLIENT_ID);
        assert.ok(params.get('code_verifier'), 'PKCE code_verifier must be sent');
        assert.equal(params.has(secretKey), false, 'PKCE exchange must omit secret');
        return new Response(
          JSON.stringify({
            ok: true,
            team: { id: 'T1', name: 'Example Team' },
            authed_user: {
              id: 'U1',
              scope: 'channels:read,chat:write',
              access_token: mockAccessToken,
              refresh_token: mockRefreshToken,
              expires_in: 43200,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(started.status, 'waiting');
    const startedUrl = new URL(started.authorizeUrl);
    const validState = startedUrl.searchParams.get('state');
    assert.ok(/^[a-f0-9]+\.\d+$/.test(validState || ''), 'state must embed loopback port suffix');
    assert.ok(startedUrl.searchParams.get('code_challenge'));

    const badRes = await httpGetLocal(`${started.localCallbackUrl}?code=evil&state=wrong-state`);
    assert.equal(badRes.status, 400);
    assert.equal(authorizedPayload, null);

    const goodRes = await httpGetLocal(
      `${started.localCallbackUrl}?code=good-code-1&state=${encodeURIComponent(validState)}`
    );
    assert.equal(goodRes.status, 200);
    assert.equal(authorizedPayload?.accessToken, mockAccessToken);
    assert.equal(authorizedPayload?.refreshToken, mockRefreshToken);
    assert.ok(authorizedPayload?.tokenExpiresAt > Date.now() + 3600 * 1000);
    assert.equal(manager.getStatus().status, 'succeeded');
    assert.equal(manager.getStatus().account?.teamName, 'Example Team');
  } finally {
    manager.cancel();
  }

  // 2. Concurrent ensureFreshIdentityToken rotates once via SQLite lock, token_expired retries once, invalid_grant records auth_notice
  const tmpRefresh = makeTempDir('slack-sidebar-refresh-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpRefresh;
  const db1 = openDatabase();
  const db2 = openDatabase();
  const origFetch = globalThis.fetch;

  try {
    upsertIdentityConfig({
      id: 'user-test', kind: 'user', accessToken: 'xoxe.xoxp-expiring-1',
      refreshToken: 'xoxe-mock-refresh-1',
      tokenExpiresAt: Date.now() + 60 * 1000, // within 15m buffer -> triggers proactive refresh
    });

    let refreshCallCount = 0;
    const mockRefreshFetch = async (_url, init) => {
      refreshCallCount += 1;
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('grant_type'), 'refresh_token');
      assert.equal(params.has(secretKey), false);
      await new Promise((r) => setTimeout(r, 40));
      return new Response(
        JSON.stringify({
          ok: true,
          access_token: 'xoxe.xoxp-rotated-2',
          refresh_token: 'xoxe-mock-rotated-2',
          expires_in: 43200,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const [c1, c2] = await Promise.all([
      ensureFreshIdentityToken(db1, 'user-test', { fetchFn: mockRefreshFetch }),
      ensureFreshIdentityToken(db2, 'user-test', { fetchFn: mockRefreshFetch }),
    ]);
    assert.equal(refreshCallCount, 1, 'Cross-process SQLite lock must serialize concurrent refreshes');
    assert.equal(c1.accessToken, 'xoxe.xoxp-rotated-2');
    assert.equal(c2.accessToken, 'xoxe.xoxp-rotated-2');
    assert.equal(loadConfig().identities[0].refreshToken, 'xoxe-mock-rotated-2');
    const statRefresh = fs.statSync(path.join(tmpRefresh, 'config.json'));
    assert.equal(statRefresh.mode & 0o777, 0o600);

    // Retry once on token_expired during slack-api postMessage
    db1.upsertChannels([{ id: 'C_DEV', name: 'dev-channel', kind: 'public_channel' }]);
    let postAttempts = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('oauth.v2.access')) {
        return new Response(
          JSON.stringify({
            ok: true,
            access_token: 'xoxe.xoxp-rotated-3',
            refresh_token: 'xoxe-mock-rotated-3',
            expires_in: 43200,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('chat.postMessage')) {
        postAttempts += 1;
        if (postAttempts === 1) {
          return new Response(JSON.stringify({ ok: false, error: 'token_expired' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        assert.equal(init.headers.Authorization, 'Bearer xoxe.xoxp-rotated-3');
        return new Response(
          JSON.stringify({ ok: true, ts: '950.001', message: { user: 'U_SELF', text: 'hello' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const posted = await postMessageAsIdentity(
      db1,
      loadConfig(), loadConfig().identities[0],
      { channelId: 'C_DEV', text: 'hello' }
    );
    assert.equal(postAttempts, 2);
    assert.equal(posted.ts, '950.001');
    assert.equal(loadConfig().identities[0].accessToken, 'xoxe.xoxp-rotated-3');

    // Terminal invalid_grant records auth_notice cleanly
    await assert.rejects(
      () =>
        ensureFreshIdentityToken(db1, 'user-test', {
          force: true,
          fetchFn: async () =>
            new Response(JSON.stringify({ ok: false, error: 'invalid_grant' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        }),
      (err) => err?.slackError === 'invalid_grant'
    );
    const notice = db1.getKv('identity_auth_notice:user-test', null);
    assert.equal(notice?.code, 'invalid_grant');
    assert.ok(notice?.message.includes('重新授权'));

    // Direct refresh helper sanity check
    const directRot = await refreshSlackOAuthToken({
      clientId: PUBLIC_SLACK_CLIENT_ID,
      refreshToken: 'xoxe-mock-rotated-3',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ ok: true, access_token: 'xoxe.xoxp-direct', refresh_token: 'xoxe-mock-direct', expires_in: 43200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.equal(directRot.accessToken, 'xoxe.xoxp-direct');
  } finally {
    globalThis.fetch = origFetch;
    db1.close();
    db2.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpRefresh, { recursive: true, force: true });
  }

  // 3. MCP zero-arg app_start_user_oauth, then removing the identity clears both tokens without leaks
  const tmpData = makeTempDir('slack-sidebar-v200-auth-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  upsertIdentityConfig({
    id: 'user-test', kind: 'user', accessToken: 'xoxe.xoxp-live-secret-token-654321',
    refreshToken: 'xoxe-mock-live-refresh-token-123456',
    tokenExpiresAt: Date.now() + 43200 * 1000,
  });

  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v200-auth-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const startRes = await rpc.request('tools/call', { name: 'app_start_user_oauth', arguments: {} });
    const startUrl = new URL(startRes.structuredContent.oauthStatus.authorizeUrl);
    assert.equal(startUrl.searchParams.get('client_id'), PUBLIC_SLACK_CLIENT_ID);
    assert.ok(startUrl.searchParams.get('code_challenge'));
    await rpc.request('tools/call', { name: 'app_cancel_oauth', arguments: {} });

    const getCfg = await rpc.request('tools/call', { name: 'slack_get_config', arguments: {} });
    const getCfgStr = JSON.stringify(getCfg);
    assert.equal(getCfgStr.includes('xoxe.xoxp-live-secret-token-654321'), false);
    assert.equal(getCfgStr.includes('xoxe-mock-live-refresh-token-123456'), false);
    assert.equal(getCfg.structuredContent.values.identities[0].hasAccessToken, true);
    assert.equal(getCfg.structuredContent.values.identities[0].hasRefreshToken, true);

    const removeRes = await rpc.request('tools/call', {
      name: 'app_remove_identity',
      arguments: { paneId: 'pane-v200', identityId: 'user-test' },
    });
    assert.equal(removeRes.structuredContent.stage, 'unbound');
    assert.deepEqual(removeRes.structuredContent.config.identities, []);
    assert.equal(removeRes.structuredContent.identities.length, 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('formatOutgoingMentions, postMessage live mention translation, and UI bootstrap users list', async () => {
  const { formatOutgoingMentions, postMessageAsIdentity } = await import('../src/shared/slack-api.mjs');

  const users = [
    { id: 'U_ANDY', name: 'andy', display_name: 'Andy', is_bot: false },
    { id: 'U_ALEX', name: 'alex.chen', display_name: 'Alex Chen', is_bot: false },
    { id: 'U_SELF', name: 'alice', display_name: 'alice', is_bot: false },
  ];

  // 1. Display names, dotted handles, broadcasts, email/code protection, native token preservation
  const res1 = formatOutgoingMentions(
    '请 @Andy 和 @Alex Chen（或 @alex.chen）确认，通知 @here 与 @channel；邮件 test@andy.com，代码 `@Andy` 不变',
    users
  );
  assert.equal(
    res1.slackText,
    '请 <@U_ANDY> 和 <@U_ALEX>（或 <@U_ALEX>）确认，通知 <!here> 与 <!channel>；邮件 test@andy.com，代码 `@Andy` 不变'
  );
  assert.equal(
    res1.displayText,
    '请 @Andy 和 @Alex Chen（或 @Alex Chen）确认，通知 @here 与 @channel；邮件 test@andy.com，代码 `@Andy` 不变'
  );
  assert.equal(res1.resolvedCount, 5);

  const resNative = formatOutgoingMentions('已收到 <@U_ANDY> 触发，继续联系 @alice', users);
  assert.equal(resNative.slackText, '已收到 <@U_ANDY> 触发，继续联系 <@U_SELF>');
  assert.equal(resNative.displayText, '已收到 @Andy 触发，继续联系 @alice');

  const resFence = formatOutgoingMentions('```js\nconst who = "@Andy";\n```\n实际通知 @Andy', users);
  assert.equal(resFence.slackText, '```js\nconst who = "@Andy";\n```\n实际通知 <@U_ANDY>');

  // 2. Live postMessage sends <@U_ANDY> + <!here> to Slack while storing readable @Andy + @here in SQLite
  const tmpData = makeTempDir('slack-sidebar-mentions-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const db = openDatabase();

  const origFetch = globalThis.fetch;
  let sentBody = null;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat.postMessage')) {
      sentBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          ok: true,
          ts: '900.001',
          message: { user: 'U_SELF', text: sentBody.text },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL in mention test: ${url}`);
  };

  try {
    db.upsertUsers(users);
    assert.equal(db.listUsers({ includeBots: false }).length, 3);
    db.upsertChannels([{ id: 'C_DEV', name: 'dev-channel', kind: 'public_channel' }]);

    const sentRecord = await postMessageAsIdentity(
      db,
      { identities: [] }, { id: 'user-andy', kind: 'user', accessToken: 'xoxp-mock-token' },
      { channelId: 'C_DEV', text: '@Andy 请看下 @here' }
    );
    assert.equal(sentBody?.text, '<@U_ANDY> 请看下 <!here>');
    assert.equal(sentRecord.text, '@Andy 请看下 @here');
    const stored = db.getMessage('C_DEV', '900.001');
    assert.equal(stored?.text, '@Andy 请看下 @here');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }

  // 3. app_get_bootstrap exposes SQLite users for @ autocomplete
  const tmpMcp = makeTempDir('slack-sidebar-mcp-users-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpMcp;
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  upsertIdentityConfig({
    id: 'bot-users',
    kind: 'bot',
    name: 'UsersBot',
    userId: 'U_USERS_BOT',
    accessToken: 'xoxb-users-token',
  });
  const usersDb = openDatabase();
  try {
    usersDb.upsertUsers(users);
  } finally {
    usersDb.close();
  }

  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpMcp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v190-users-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const boot = await rpc.request('tools/call', {
      name: 'app_get_bootstrap',
      arguments: { paneId: 'pane-v190', identityId: 'bot-users' },
    });
    assert.ok(Array.isArray(boot.structuredContent.users));
    assert.ok(boot.structuredContent.users.some((u) => u.display_name === 'Alex Chen'));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpMcp, { recursive: true, force: true });
  }
});

test('supports message quoting, chat.delete recall, db.deleteMessage reply_count sync, and MCP delete tools', async () => {
  const {
    deleteMessageAsIdentity,
    formatQuotedText,
    postMessageAsIdentity,
  } = await import('../src/shared/slack-api.mjs');

  // 1. formatQuotedText formats multi-line Slack blockquote with truncation
  const qShort = formatQuotedText(
    { user_name: 'Andy', text: '第一行需求\n第二行补充' },
    '收到，按这个改'
  );
  assert.equal(qShort, '> *Andy*：\n> 第一行需求\n> 第二行补充\n\n收到，按这个改');

  const longSrc = 'A'.repeat(280);
  const qLong = formatQuotedText({ user_id: 'U_LONG', text: longSrc }, 'ok');
  assert.ok(qLong.startsWith('> *U_LONG*：\n> '));
  assert.ok(qLong.includes('...'));

  // 2. db.deleteMessage decrements parent reply_count and live deleteMessage/deleteMessageAsIdentity call chat.delete
  const tmpData = makeTempDir('slack-sidebar-quote-recall-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const db = openDatabase();

  const origFetch = globalThis.fetch;
  let deletedPayload = null;
  let postedQuotePayload = null;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('chat.postMessage')) {
      postedQuotePayload = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ ok: true, ts: '200.004', message: { user: 'U_BOT_Q', text: postedQuotePayload.text } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('chat.delete')) {
      deletedPayload = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ ok: true, channel: deletedPayload.channel, ts: deletedPayload.ts }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    db.upsertUsers([
      { id: 'U_SELF', name: 'alice', display_name: 'alice', is_bot: false },
      { id: 'U_ANDY', name: 'andy', display_name: 'Andy', is_bot: false },
    ]);
    db.upsertChannels([
      { id: 'C_DEV', name: 'dev-channel', kind: 'public_channel', unread_count: 0, last_ts: '100.000' },
    ]);

    db.upsertMessages(
      [
        { channel_id: 'C_DEV', ts: '200.001', user_id: 'U_ANDY', user_name: 'Andy', text: '主消息', source: 'poll' },
        { channel_id: 'C_DEV', ts: '200.002', thread_ts: '200.001', user_id: 'U_SELF', user_name: 'alice', text: '准备撤回的回复', source: 'sent' },
      ]
    );
    db.bumpParentReplyCount('C_DEV', '200.001');
    assert.equal(db.getMessage('C_DEV', '200.001').reply_count, 1);

    // Deleting a thread reply removes row and decrements parent reply_count back to 0
    const dbDel = db.deleteMessage('C_DEV', '200.002');
    assert.equal(dbDel.deleted, true);
    assert.equal(db.getMessage('C_DEV', '200.002'), null);
    assert.equal(db.getMessage('C_DEV', '200.001').reply_count, 0);

    // Live deleteMessage calls chat.delete and removes from SQLite
    db.upsertMessages([
      {
        channel_id: 'C_DEV',
        ts: '200.003',
        thread_ts: null,
        user_id: 'U_SELF',
        user_name: 'alice',
        text: '测试 live 撤回',
        source: 'sent',
      },
    ]);
    const liveDel = await deleteMessageAsIdentity(
      db, { identities: [] }, { id: 'user-quote', kind: 'user', accessToken: 'xoxp-mock' },
      { channelId: 'C_DEV', ts: '200.003' }
    );
    assert.deepEqual(deletedPayload, { channel: 'C_DEV', ts: '200.003' });
    assert.equal(liveDel.deleted, true);
    assert.equal(db.getMessage('C_DEV', '200.003'), null);

    // Identity-level quoted postMessageAsIdentity + deleteMessageAsIdentity recall
    const botIdent = { id: 'bot-quote', kind: 'bot', name: 'QuoteBot', userId: 'U_BOT_Q', accessToken: 'xoxb-quote' };
    const quotedText = formatQuotedText(db.getMessage('C_DEV', '200.001'), '我引用一下上面这条');
    const qRec = await postMessageAsIdentity(db, { identities: [botIdent] }, botIdent, {
      channelId: 'C_DEV',
      text: quotedText,
    });
    assert.ok(postedQuotePayload.text.startsWith('> *Andy*：'));
    assert.equal(qRec.ts, '200.004');
    const botDel = await deleteMessageAsIdentity(db, { identities: [botIdent] }, botIdent, {
      channelId: 'C_DEV',
      ts: '200.004',
    });
    assert.deepEqual(deletedPayload, { channel: 'C_DEV', ts: '200.004' });
    assert.equal(botDel.deleted, true);
    assert.equal(db.getMessage('C_DEV', '200.004'), null);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }

  // 3. MCP tool registration & validation for app_delete_message and slack_delete_message
  const tmpMcp = makeTempDir('slack-sidebar-mcp-recall-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpMcp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v110-recall-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const toolsList = await rpc.request('tools/list', {});
    assert.ok(toolsList.tools.some((t) => t.name === 'slack_delete_message'));
    assert.ok(toolsList.tools.some((t) => t.name === 'app_delete_message'));

    const missingIdentDel = await rpc.request('tools/call', {
      name: 'app_delete_message',
      arguments: { identityId: 'nonexistent', channelId: 'C_DEV', ts: '200.001' },
    });
    assert.equal(missingIdentDel.isError, true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmpMcp, { recursive: true, force: true });
  }
});

test('Compact wakeup prompt formatting, always-on plugin rule, and MCP server instructions work cleanly', async () => {
  const { buildIdentityWakeupPrompt } = await import('../src/shared/wakeup-matcher.mjs');

  // 1. Top-level channel message with real Unix epoch shows (HH:mm), cleans Slack mrkdwn, no self_mention noise or bottom prose
  const topPrompt = buildIdentityWakeupPrompt({ id: 'bot-test', name: 'Test' },
    {
      channel_id: 'C0CPF5AQ2LE',
      ts: '1796396875.793469',
      user_name: 'Andy',
      text: '@lihx 看下 <https://github.com/org/repo/issues/79|Issue #79> 和 <https://example.com> 通知 <#C01OPS|ops> <!here> &amp; 检查 A &lt; B &gt; C',
    },
    { id: 'C0CPF5AQ2LE', name: 'hiweixiu-dev', kind: 'public_channel' },
    'self_mention:<@U0CQB9KNULQ>'
  );
  const topLines = topPrompt.split('\n');
  assert.match(topLines[0], /^\[Slack -> @Test\] #hiweixiu-dev \| Andy \(\d{2}:\d{2}\)$/);
  assert.equal(
    topLines[1],
    '@lihx 看下 Issue #79 (https://github.com/org/repo/issues/79) 和 https://example.com 通知 #ops @here & 检查 A < B > C'
  );
  assert.equal(topLines[2], '');
  assert.equal(topLines[3], 'ref: identity=bot-test channel=C0CPF5AQ2LE ts=1796396875.793469');
  assert.equal(topPrompt.includes('self_mention'), false);
  assert.equal(topPrompt.includes('右侧 Slack'), false);
  assert.equal(topPrompt.includes('·'), false);

  // 2. Thread reply includes (线程回复) and both thread= and ts= in ref
  const threadPrompt = buildIdentityWakeupPrompt({ id: 'bot-test', name: 'Test' },
    {
      channel_id: 'C0CPF5AQ2LE',
      ts: '1796395899.281709',
      thread_ts: '1796384395.618729',
      user_name: 'Andy',
      text: '@yuec main 已恢复全绿',
    },
    { id: 'C0CPF5AQ2LE', name: 'hiweixiu-dev', kind: 'public_channel' },
    'self_mention:<@U0CQB9KNULQ>'
  );
  assert.match(
    threadPrompt.split('\n')[0],
    /^\[Slack -> @Test\] #hiweixiu-dev \(线程回复\) \| Andy \(\d{2}:\d{2}\)$/
  );
  assert.ok(
    threadPrompt.endsWith(
      '\n\nref: identity=bot-test channel=C0CPF5AQ2LE thread=1796384395.618729 ts=1796395899.281709'
    )
  );

  // 3. Parent message with thread_ts === ts must be treated as top-level (no (线程回复) or thread=)
  const parentSameTsPrompt = buildIdentityWakeupPrompt({ id: 'bot-test', name: 'Test' },
    {
      channel_id: 'C0CPF5AQ2LE',
      ts: '1796384395.618729',
      thread_ts: '1796384395.618729',
      user_name: 'Andy',
      text: '主贴本身带 replies 时 Slack 会把 thread_ts 设为等于 ts',
    },
    { id: 'C0CPF5AQ2LE', name: 'hiweixiu-dev', kind: 'public_channel' },
    'all_messages'
  );
  assert.equal(parentSameTsPrompt.includes('(线程回复)'), false);
  assert.equal(parentSameTsPrompt.includes('thread='), false);
  assert.ok(parentSameTsPrompt.endsWith('\n\nref: identity=bot-test channel=C0CPF5AQ2LE ts=1796384395.618729'));

  // 4. 1:1 DM & group DM labels avoid #DM:
  const dmPrompt = buildIdentityWakeupPrompt({ id: 'bot-test', name: 'Test' },
    {
      channel_id: 'D_ANDY',
      ts: '700.001',
      user_name: 'Andy',
      text: '在吗',
    },
    { id: 'D_ANDY', name: 'DM: Andy', kind: 'im' },
    'direct_message'
  );
  assert.equal(dmPrompt, '[Slack -> @Test] 私信 | Andy\n在吗\n\nref: identity=bot-test channel=D_ANDY ts=700.001');

  const mpimPrompt = buildIdentityWakeupPrompt({ id: 'bot-test', name: 'Test' },
    {
      channel_id: 'G_OPS',
      ts: '700.002',
      user_name: 'Bob',
      text: '紧急排查',
    },
    { id: 'G_OPS', name: '核心应急群', kind: 'mpim' },
    'keyword:P0'
  );
  assert.equal(
    mpimPrompt,
    '[Slack -> @Test] 群聊 核心应急群 | Bob [关键词: P0]\n紧急排查\n\nref: identity=bot-test channel=G_OPS ts=700.002'
  );

  // 5. Plugin rule rules/AGENTS.md exists with no frontmatter and contains core guidance
  const rulePath = path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md');
  assert.ok(fs.existsSync(rulePath), 'rules/AGENTS.md must exist');
  const ruleText = fs.readFileSync(rulePath, 'utf8');
  assert.equal(ruleText.startsWith('---'), false, 'plugin rule must not have YAML frontmatter');
  assert.ok(ruleText.includes('[Slack -> @Name]'));
  assert.ok(ruleText.includes('slack_read_messages'));
  assert.ok(ruleText.includes('slack_send_message'));
  assert.equal(ruleText.includes('·'), false);

  // 6. MCP initialize returns instructions mentioning [Slack -> @Name] and slack_send_message
  const tmpMcp = makeTempDir('slack-sidebar-instr-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpMcp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  try {
    const initRes = await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'instr-test', version: '1.0.0' },
    });
    assert.ok(typeof initRes.instructions === 'string' && initRes.instructions.length > 0);
    assert.ok(initRes.instructions.includes('[Slack -> @Name]'));
    assert.ok(initRes.instructions.includes('slack_send_message'));
    assert.equal(initRes.instructions.includes('·'), false);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmpMcp, { recursive: true, force: true });
  }
});

test('app_search_messages supports single-channel, cross-channel, thread reply, sender-name, and empty queries', async () => {
  const tmpData = makeTempDir('slack-sidebar-msgsearch-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');

  try {
    upsertIdentityConfig({
      id: 'bot-search',
      kind: 'bot',
      name: 'SearchBot',
      userId: 'U_SEARCH_BOT',
      accessToken: 'xoxb-search-token',
    });
    const db = openDatabase();
    try {
      db.upsertChannels([
        { id: 'C_ENG_INCIDENTS', name: 'eng-incidents', kind: 'public_channel', last_ts: '900.002' },
        { id: 'C_SUPPLY_CHAIN', name: 'supply-chain-ops', kind: 'public_channel', last_ts: '900.003' },
      ]);
      db.reconcileIdentityChannels('bot-search', ['C_ENG_INCIDENTS', 'C_SUPPLY_CHAIN']);
      db.upsertMessages(
        [
          {
            channel_id: 'C_ENG_INCIDENTS',
            ts: '900.001',
            user_id: 'U_ALEX',
            user_name: 'Alex Chen',
            text: '网关超时排查主贴 #search-root',
            source: 'poll',
          },
          {
            channel_id: 'C_ENG_INCIDENTS',
            ts: '900.002',
            thread_ts: '900.001',
            user_id: 'U_SARAH',
            user_name: 'SarahLin',
            text: '线程回复补充链路日志 #unique-needle',
            source: 'poll',
          },
          {
            channel_id: 'C_SUPPLY_CHAIN',
            ts: '900.003',
            user_id: 'U_MIKE',
            user_name: 'MikeOps',
            text: '跨频道库存同步告警 #unique-needle',
            source: 'poll',
          },
        ]
      );
    } finally {
      db.close();
    }

    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'msgsearch-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-search', identityId: 'bot-search' },
    });

    // 1. Single-channel text search includes thread reply and scopes to channelId
    const chRes = await rpc.request('tools/call', {
      name: 'app_search_messages',
      arguments: { identityId: 'bot-search', query: '#unique-needle', channelId: 'C_ENG_INCIDENTS' },
    });
    assert.equal(chRes.structuredContent.usedSlackApi, false);
    assert.equal(chRes.structuredContent.results.length, 1);
    assert.equal(chRes.structuredContent.results[0].ts, '900.002');
    assert.equal(chRes.structuredContent.results[0].thread_ts, '900.001');

    // 2. Cross-channel search finds matches across both channels
    const allRes = await rpc.request('tools/call', {
      name: 'app_search_messages',
      arguments: { identityId: 'bot-search', query: '#unique-needle' },
    });
    assert.equal(allRes.structuredContent.results.length, 2);
    assert.ok(
      allRes.structuredContent.results.some((r) => r.channel_id === 'C_ENG_INCIDENTS')
    );
    assert.ok(
      allRes.structuredContent.results.some((r) => r.channel_id === 'C_SUPPLY_CHAIN')
    );

    // 3. Sender display name search matches user_name
    const senderRes = await rpc.request('tools/call', {
      name: 'app_search_messages',
      arguments: { identityId: 'bot-search', query: 'SarahLin', channelId: 'C_ENG_INCIDENTS' },
    });
    assert.equal(senderRes.structuredContent.results.length, 1);
    assert.equal(senderRes.structuredContent.results[0].ts, '900.002');

    // 4. Empty query returns clean empty array
    const emptyRes = await rpc.request('tools/call', {
      name: 'app_search_messages',
      arguments: { identityId: 'bot-search', query: '   ', channelId: 'C_ENG_INCIDENTS' },
    });
    assert.deepEqual(emptyRes.structuredContent.results, []);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});


test('Reject unknown config schemas, secret hygiene across summaries/oauth, identity deduplication, and saveConfig preservation', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-cfg-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const {
    getConfigWithSchema,
    getSafeConfigSummary,
    loadConfig,
    saveAppFactoryConfig,
    saveConfig,
    upsertIdentityConfig,
  } = await import('../src/shared/config.mjs');

  try {
    const cfgPath = path.join(tmpData, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 3, identities: [{ id: 'obsolete' }] }));
    assert.throws(() => loadConfig(), /Unsupported Slack Sidebar config schema/);
    fs.writeFileSync(cfgPath, '{"configToken": secret-placeholder}');
    assert.throws(() => saveConfig({ pollIntervalSec: 8 }), /^Error: Invalid Slack Sidebar config JSON\./);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"configToken": secret-placeholder}');
    fs.unlinkSync(cfgPath);
    upsertIdentityConfig({
      id: 'user-main', kind: 'user', accessToken: 'xoxp-test-secret-111111',
      refreshToken: 'xoxe-test-refresh-222222',
    });

    // 2. Identity pool deduplication by (kind, teamId, userId) + secret preservation on partial update
    const firstBot = upsertIdentityConfig({
      kind: 'bot',
      name: '主控',
      teamId: 'T100',
      teamName: 'Acme',
      userId: 'U_BOT_LEAD',
      botId: 'B_LEAD',
      clientId: 'C_APP_1',
      clientSecret: 'secret-client-333333',
      accessToken: 'xoxb-lead-secret-444444',
      refreshToken: 'xoxe-lead-refresh-555555',
    });
    assert.ok(firstBot.identity.id.startsWith('bot-'));
    const createdId = firstBot.identity.id;

    // Second upsert without id matches same (kind, teamId, userId) and preserves secrets when omitted/blank
    const secondBot = upsertIdentityConfig({
      kind: 'bot',
      name: 'Tech Lead',
      teamId: 'T100',
      userId: 'U_BOT_LEAD',
      clientSecret: '',
      accessToken: '',
      aliases: ['主控', 'lead'],
    });
    assert.equal(secondBot.identity.id, createdId);
    assert.equal(secondBot.identity.name, 'Tech Lead');
    assert.equal(secondBot.identity.accessToken, 'xoxb-lead-secret-444444');
    assert.equal(secondBot.identity.refreshToken, 'xoxe-lead-refresh-555555');
    assert.equal(secondBot.identity.clientSecret, 'secret-client-333333');
    assert.deepEqual(secondBot.identity.aliases, ['主控', 'lead']);

    // 3. saveAppFactoryConfig + saveConfig preserves existing identities & appFactory
    saveAppFactoryConfig({
      configToken: 'xoxe.xoxp-factory-token-666666',
      configRefreshToken: 'xoxe-1-factory-refresh-777777',
      expiresAt: Date.now() + 3600 * 1000,
    });
    const afterGlobalSave = saveConfig({ pollIntervalSec: 9 });
    assert.equal(afterGlobalSave.pollIntervalSec, 9);
    assert.equal(afterGlobalSave.identities.length, 2);
    assert.equal(afterGlobalSave.appFactory.configRefreshToken, 'xoxe-1-factory-refresh-777777');

    // 4. Safe summaries omit every secret string completely
    const safeStr = JSON.stringify({
      summary: getSafeConfigSummary(afterGlobalSave),
      withSchema: getConfigWithSchema(afterGlobalSave),
    });
    for (const secret of [
      'xoxp-test-secret-111111',
      'xoxe-test-refresh-222222',
      'secret-client-333333',
      'xoxb-lead-secret-444444',
      'xoxe-lead-refresh-555555',
      'xoxe.xoxp-factory-token-666666',
      'xoxe-1-factory-refresh-777777',
    ]) {
      assert.equal(safeStr.includes(secret), false, `Secret leaked in safe summary: ${secret}`);
    }
  } finally {
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Bot Manifest YAML escaping, App Factory token rotation with SQLite lock, apps.manifest.create retry, and bot OAuth', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-factory-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const {
    buildBotManifest,
    buildCreateBotAppUrl,
    createOAuthSessionManager,
    createSlackBotAppFromManifest,
    ensureFreshConfigToken,
    formatBotManifestYaml,
    rotateSlackConfigToken,
    sanitizeBotDisplayName,
    validateNewBotEnglishName,
  } = await import('../src/shared/oauth.mjs');
  const { loadConfig, saveAppFactoryConfig } = await import('../src/shared/config.mjs');
  const { openDatabase } = await import('../src/shared/db.mjs');

  const db1 = openDatabase();
  const db2 = openDatabase();

  try {
    // 1. CJK + special char escaping + truncation in formatBotManifestYaml & root manifest check
    const longName = '主控 "Tech-Lead": QA & DevOps #1234567890 ExtraLongSuffix';
    const yaml = formatBotManifestYaml({ name: longName, includeOAuthRedirect: true });
    assert.ok(yaml.includes('always_online: true'));
    assert.ok(yaml.includes('socket_mode_enabled: false'));
    assert.ok(yaml.includes('https://yuec.github.io/slack-sidebar/oauth-callback.html'));
    assert.ok(yaml.includes('\\"Tech-Lead\\"'));
    const rootBotManifest = fs.readFileSync(path.join(PLUGIN_ROOT, 'slack-bot-manifest.yaml'), 'utf8');
    assert.equal(rootBotManifest, formatBotManifestYaml({ includeOAuthRedirect: false }),
      'slack-bot-manifest.yaml must match the manifest the panel creates');
    assert.ok(rootBotManifest.includes('channels:join'));
    assert.ok(rootBotManifest.includes('chat:write'));
    assert.ok(rootBotManifest.includes('socket_mode_enabled: false'));

    // Non-ASCII & reserved display_name sanitization for Slack Bot username generation
    const leadManifest = buildBotManifest({ name: '主控' });
    assert.equal(leadManifest.display_information.name, '主控');
    assert.equal(leadManifest.features.bot_user.display_name, 'Lead');
    const cjkFallback = buildBotManifest({ name: '需求收集' });
    assert.match(cjkFallback.features.bot_user.display_name, /^agent-[a-f0-9]{6}$/);
    assert.equal(sanitizeBotDisplayName('slackbot'), 'slackbot-bot');
    const cjkDeepUrl = new URL(buildCreateBotAppUrl({ name: '主控' }));
    const cjkDeepManifest = JSON.parse(cjkDeepUrl.searchParams.get('manifest_json') || '{}');
    assert.equal(cjkDeepManifest.features?.bot_user?.display_name, 'Lead');

    // Strict English Bot name validator for streamlined onboarding
    for (const valid of ['PM', 'Lead', 'Coder', 'Agile PM', 'Dev-Bot_2']) {
      assert.equal(validateNewBotEnglishName(valid).ok, true, `expected valid: ${valid}`);
    }
    for (const bad of ['', 'A', '主控', 'Lead主控', '1234', '-bad', 'bad-', 'slackbot', 'a'.repeat(36)]) {
      assert.equal(validateNewBotEnglishName(bad).ok, false, `expected invalid: ${bad}`);
    }

    // 2. tooling.tokens.rotate sends NO Authorization header and parses exp
    const rot = await rotateSlackConfigToken({
      refreshToken: 'xoxe-1-init',
      fetchFn: async (url, init) => {
        assert.equal(url, 'https://slack.com/api/tooling.tokens.rotate');
        assert.equal(Boolean(init.headers?.Authorization), false, 'tooling.tokens.rotate must NOT send Authorization');
        const params = new URLSearchParams(init.body);
        assert.equal(params.get('refresh_token'), 'xoxe-1-init');
        return new Response(
          JSON.stringify({
            ok: true,
            token: 'xoxe.xoxp-rotated-cfg-1',
            refresh_token: 'xoxe-1-rotated-1',
            exp: 1893456000,
            team_id: 'T_FACT',
            user_id: 'U_FACT',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(rot.configToken, 'xoxe.xoxp-rotated-cfg-1');
    assert.equal(rot.expiresAt, 1893456000 * 1000);

    // 3. Concurrent ensureFreshConfigToken rotates once via SQLite lock
    saveAppFactoryConfig({
      configToken: 'xoxe.xoxp-stale-cfg',
      configRefreshToken: 'xoxe-1-stale-ref',
      expiresAt: Date.now() + 60 * 1000,
    });
    let rotateCount = 0;
    const lockFetch = async () => {
      rotateCount += 1;
      await new Promise((r) => setTimeout(r, 35));
      return new Response(
        JSON.stringify({
          ok: true,
          token: 'xoxe.xoxp-locked-cfg',
          refresh_token: 'xoxe-1-locked-ref',
          exp: Math.floor(Date.now() / 1000) + 43200,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const [f1, f2] = await Promise.all([
      ensureFreshConfigToken(db1, { fetchFn: lockFetch }),
      ensureFreshConfigToken(db2, { fetchFn: lockFetch }),
    ]);
    assert.equal(rotateCount, 1);
    assert.equal(f1.configToken, 'xoxe.xoxp-locked-cfg');
    assert.equal(f2.configToken, 'xoxe.xoxp-locked-cfg');

    // 4. createSlackBotAppFromManifest retries once on token_expired
    let manifestAttempts = 0;
    const created = await createSlackBotAppFromManifest(db1, {
      name: 'Coder',
      fetchFn: async (url) => {
        if (String(url).includes('tooling.tokens.rotate')) {
          return new Response(
            JSON.stringify({
              ok: true,
              token: 'xoxe.xoxp-refreshed-for-create',
              refresh_token: 'xoxe-1-refreshed-for-create',
              exp: Math.floor(Date.now() / 1000) + 43200,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        manifestAttempts += 1;
        if (manifestAttempts === 1) {
          return new Response(JSON.stringify({ ok: false, error: 'token_expired' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            app_id: 'A_CODER',
            credentials: { client_id: 'CID_CODER', client_secret: 'CSEC_CODER_HIDDEN' },
            oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=CID_CODER',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(manifestAttempts, 2);
    assert.equal(created.appId, 'A_CODER');
    assert.equal(created.clientId, 'CID_CODER');
    assert.equal(created.clientSecret, 'CSEC_CODER_HIDDEN');
    assert.equal(loadConfig().appFactory.configToken, 'xoxe.xoxp-refreshed-for-create');

    // 5. createOAuthSessionManager kind='bot' exchanges xoxb- & never exposes clientSecret in getStatus()
    let botAuthResult = null;
    const mgr = createOAuthSessionManager({
      onAuthorized: async (payload) => {
        botAuthResult = payload;
        return {
          identityId: 'bot-coder',
          kind: 'bot',
          name: payload.requestedName,
          userId: payload.botUserId,
        };
      },
    });
    try {
      const started = await mgr.start({
        kind: 'bot',
        clientId: 'CID_CODER',
        clientSecret: 'CSEC_CODER_HIDDEN',
        appId: 'A_CODER',
        paneId: 'pane-coder',
        requestedName: 'Coder',
        note: '但是新权限没有加上。',
        preferredPort: 0,
        fetchFn: async (_url, init) => {
          const p = new URLSearchParams(init.body);
          assert.equal(p.get('client_id'), 'CID_CODER');
          assert.equal(p.get('client_secret'), 'CSEC_CODER_HIDDEN');
          assert.equal(p.has('code_verifier'), false);
          return new Response(
            JSON.stringify({
              ok: true,
              app_id: 'A_CODER',
              access_token: 'xoxb-coder-oauth-999',
              bot_user_id: 'U_BOT_CODER',
              team: { id: 'T_FACT', name: 'Factory Team' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        },
      });
      assert.equal(JSON.stringify(mgr.getStatus()).includes('CSEC_CODER_HIDDEN'), false);
      const authUrl = new URL(started.authorizeUrl);
      assert.ok(authUrl.searchParams.get('scope')?.includes('chat:write'));
      assert.equal(authUrl.searchParams.has('user_scope'), false);

      const state = authUrl.searchParams.get('state');
      const cbRes = await httpGetLocal(
        `${started.localCallbackUrl}?code=bot-code-1&state=${encodeURIComponent(state)}`
      );
      assert.equal(cbRes.status, 200);
      assert.equal(botAuthResult?.accessToken, 'xoxb-coder-oauth-999');
      assert.equal(botAuthResult?.botUserId, 'U_BOT_CODER');
      assert.equal(mgr.getStatus().status, 'succeeded');
      // What authorizing did not change reaches the browser page and the panel.
      assert.match(cbRes.body, /但是新权限没有加上。/);
      assert.equal(mgr.getStatus().note, '但是新权限没有加上。');
      assert.equal(JSON.stringify(mgr.getStatus()).includes('CSEC_CODER_HIDDEN'), false);
    } finally {
      mgr.cancel();
    }
  } finally {
    db1.close();
    db2.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Bot discovery and OAuth exclude DMs before history fetch, human accounts keep DMs', async (t) => {
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { normalizeIdentity } = await import('../src/shared/config.mjs');
  const { syncIdentityChannels } = await import('../src/shared/slack-api.mjs');
  const { BOT_OAUTH_SCOPES, USER_OAUTH_SCOPES, buildBotManifest, formatBotManifestYaml } =
    await import('../src/shared/oauth.mjs');
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const scopes = ['im:history', 'im:read', 'mpim:history', 'mpim:read'];
  const yaml = fs.readFileSync(path.join(PLUGIN_ROOT, 'slack-bot-manifest.yaml'), 'utf8');
  for (const scope of scopes) {
    assert.ok(USER_OAUTH_SCOPES.includes(scope));
    assert.ok(!BOT_OAUTH_SCOPES.includes(scope));
    assert.ok(!buildBotManifest().oauth_config.scopes.bot.includes(scope));
    assert.ok(!formatBotManifestYaml().includes(scope));
    assert.ok(!yaml.includes(scope));
  }
  const bot = normalizeIdentity({ id: 'bot', kind: 'bot', accessToken: 'test-bot' });
  const user = normalizeIdentity({ id: 'user', kind: 'user', accessToken: 'test-user' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    requests.push([url.pathname, url.searchParams.get('types') || url.searchParams.get('channel')]);
    if (url.pathname === '/api/users.conversations') {
      // Even a mixed response must not trigger Bot DM partner or history lookups.
      return Response.json({ ok: true, channels: [
        { id: 'C1', name: 'one' }, { id: 'G1', name: 'two', is_private: true },
        { id: 'D1', is_im: true, user: 'U1' }, { id: 'G2', is_private: true, is_mpim: true },
      ] });
    }
    if (url.pathname === '/api/users.info') return Response.json({ ok: true, user: { id: 'U1', name: 'Alex' } });
    return Response.json({ ok: true, messages: [] });
  });
  const sync = await syncIdentityChannels(db, bot);
  assert.deepEqual(sync.newlyJoined, ['C1', 'G1']);
  assert.deepEqual(requests, [
    ['/api/users.conversations', 'public_channel,private_channel'],
    ['/api/conversations.history', 'C1'], ['/api/conversations.history', 'G1'],
  ]);
  requests.length = 0;
  assert.equal((await syncIdentityChannels(db, user)).total, 4);
  assert.equal(requests[0][1], 'public_channel,private_channel,mpim,im');
  db.ensureIdentityChannel(bot.id, 'G2');
  db.ensureIdentityChannel(bot.id, 'D1');
  const again = await syncIdentityChannels(db, bot);
  assert.deepEqual(again.removed.sort(), ['D1', 'G2']);
  assert.equal(db.listIdentityChannels(user.id).length, 4);
});

test('Bot skips stale DM history, unread counts, search and queued notifications but receives channel threads', async (t) => {
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { normalizeIdentity } = await import('../src/shared/config.mjs');
  const { syncIdentityChannelHistory, syncIdentityThreadReplies, searchMessagesAsIdentity } =
    await import('../src/shared/slack-api.mjs');
  const { evaluateAndEnqueueIdentityInbox, dispatchOfflineInboxItems } = await import('../src/sidecar/realtime-sidecar.mjs');
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const bot = normalizeIdentity({ id: 'bot', kind: 'bot', accessToken: 'test',
    // No session and no auto-create: offline items wait without invoking a CLI.
    target: { adapter: 'claude-code', sessionId: '', autoCreateSession: false },
    wakeup: { triggerOnAllMessages: true, triggerOnDirectMessage: true } });
  const user = normalizeIdentity({ id: 'user', kind: 'user' });
  const cfg = { identities: [bot] };
  const channels = [
    { id: 'C1', kind: 'public_channel' }, { id: 'G1', kind: 'private_channel' },
    { id: 'D1', kind: 'im' }, { id: 'G2', kind: 'mpim' },
  ];
  db.upsertChannels(channels);
  for (const id of [bot.id, user.id]) db.reconcileIdentityChannels(id, channels.map(c => c.id));
  db.upsertMessages(channels.map(c => ({
    channel_id: c.id, ts: '100.002', thread_ts: '100.001', user_id: 'U2', text: 'test message',
  })));
  const fetchSpy = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected request'); });
  for (const channelId of ['D1', 'G2']) {
    db.enqueueIdentityInbox({ identityId: bot.id, channelId, ts: '100.000', matchedRule: 'mention', prompt: 'old' });
    assert.deepEqual((await syncIdentityChannelHistory(db, cfg, bot, channelId)).messages, []);
    assert.deepEqual(await syncIdentityThreadReplies(db, cfg, bot, channelId, '100.001'), []);
  }
  assert.equal(fetchSpy.mock.callCount(), 0);
  assert.equal(evaluateAndEnqueueIdentityInbox(db, cfg).enqueued, 2);
  assert.equal(db.getIdentityChannel(bot.id, 'D1').unread_count, 0);
  assert.equal(db.getIdentityChannel(bot.id, 'G2').unread_count, 0);
  assert.deepEqual((await searchMessagesAsIdentity(db, cfg, bot, 'test')).results.map(m => m.channel_id).sort(), ['C1', 'G1']);
  assert.equal((await searchMessagesAsIdentity(db, cfg, user, 'test')).results.length, 4);
  await dispatchOfflineInboxItems(db, cfg);
  const logs = db.listIdentityInbox(bot.id);
  assert.deepEqual(logs.filter(i => i.status === 'dismissed').map(i => i.channel_id).sort(), ['D1', 'G2']);
  assert.deepEqual(logs.filter(i => i.status === 'pending_pane').map(i => i.channel_id).sort(), ['C1', 'G1']);
});

test('reconcileIdentityChannels isolation, baseline cursor_ts suppression, and channel-scoped search', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-chan-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { evaluateAndEnqueueIdentityInbox } = await import('../src/sidecar/realtime-sidecar.mjs');
  const { searchMessagesAsIdentity } = await import('../src/shared/slack-api.mjs');

  const db = openDatabase();
  try {
    db.upsertChannels([
      { id: 'C_A', name: 'alpha', kind: 'public_channel', last_ts: '100.002' },
      { id: 'C_B', name: 'beta', kind: 'public_channel', last_ts: '100.002' },
    ]);
    db.upsertMessages([
      { channel_id: 'C_A', ts: '100.001', user_id: 'U_H', user_name: 'Human', text: '@PM old history needle', source: 'poll' },
      { channel_id: 'C_B', ts: '100.002', user_id: 'U_H', user_name: 'Human', text: '@Lead secret needle in B', source: 'poll' },
    ]);

    const rec = db.reconcileIdentityChannels('bot-pm', ['C_A'], {
      baselineTsByChannel: new Map([['C_A', '100.001']]),
    });
    assert.deepEqual(rec.newlyJoined, ['C_A']);

    const cfg = {
      identities: [
        {
          id: 'bot-pm',
          kind: 'bot',
          name: 'PM',
          userId: 'U_PM',
          enabled: true,
          listenScope: 'all_joined',
          wakeup: { enabled: true, triggerOnMention: true, maxAutomatedHops: 10 },
        },
      ],
    };

    // Baseline suppresses historical @PM mention in C_A
    const eval1 = evaluateAndEnqueueIdentityInbox(db, cfg);
    assert.equal(eval1.enqueued, 0);
    assert.equal(db.listIdentityInbox('bot-pm').length, 0);

    // Search scoped strictly to bot-pm's joined channels (cannot see C_B)
    const searchRes = await searchMessagesAsIdentity(db, cfg, cfg.identities[0], 'needle');
    assert.equal(searchRes.results.length, 1);
    assert.equal(searchRes.results[0].channel_id, 'C_A');

    // Reconcile removal removes departed channel
    const rec2 = db.reconcileIdentityChannels('bot-pm', [], { removeDeparted: true });
    assert.deepEqual(rec2.removed, ['C_A']);
    assert.equal(db.listIdentityChannels('bot-pm').length, 0);
  } finally {
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('exclusive identity_leases prevent silent conflict and signal lease_lost on takeover', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-lease-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');

  const db = openDatabase();
  try {
    const now = Date.now();
    const c1 = db.claimIdentityLease('bot-pm', 'pane-1', { activeChannelId: 'C_1', nowMs: now });
    assert.equal(c1.ok, true);

    const c2 = db.claimIdentityLease('bot-pm', 'pane-2', { force: false, nowMs: now + 500 });
    assert.equal(c2.ok, false);
    assert.equal(c2.reason, 'leased_by_other');
    assert.equal(c2.holder.pane_id, 'pane-1');

    const c2Force = db.claimIdentityLease('bot-pm', 'pane-2', { force: true, nowMs: now + 600 });
    assert.equal(c2Force.ok, true);
    assert.equal(c2Force.takenOver, true);

    const oldTouch = db.touchIdentityLease('bot-pm', 'pane-1', { nowMs: now + 700 });
    assert.equal(oldTouch.ok, false);
    assert.equal(oldTouch.reason, 'lease_lost');
    assert.equal(oldTouch.holder.pane_id, 'pane-2');
  } finally {
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('3-Bot + 1-Human same-channel flow, raw_json & cursor routing, and maxAutomatedHops breaker + reset', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-agile-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { postMessageAsIdentity } = await import('../src/shared/slack-api.mjs');
  const { evaluateAndEnqueueIdentityInbox } = await import('../src/sidecar/realtime-sidecar.mjs');

  const db = openDatabase();
  const origFetch = globalThis.fetch;
  let seqTs = 10;

  globalThis.fetch = async (url, init) => {
    if (String(url).includes('chat.postMessage')) {
      const payload = JSON.parse(init.body);
      const auth = init.headers.Authorization;
      const senderMap = {
        'Bearer xoxb-pm': { user: 'U_PM', bot_id: 'B_PM' },
        'Bearer xoxb-lead': { user: 'U_LEAD', bot_id: 'B_LEAD' },
        'Bearer xoxb-coder': { user: 'U_CODER', bot_id: 'B_CODER' },
      };
      const sender = senderMap[auth] || { user: 'U_UNKNOWN', bot_id: 'B_UNKNOWN' };
      seqTs += 1;
      const ts = `2000.${String(seqTs).padStart(6, '0')}`;
      return new Response(
        JSON.stringify({
          ok: true,
          ts,
          message: {
            type: 'message',
            ts,
            user: sender.user,
            bot_id: sender.bot_id,
            text: payload.text,
            ...(payload.thread_ts ? { thread_ts: payload.thread_ts } : {}),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (String(url).includes('users.info')) {
      return new Response(JSON.stringify({ ok: false, error: 'not_found' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    const pm = upsertIdentityConfig({
      id: 'bot-pm',
      kind: 'bot',
      name: 'PM',
      handle: 'pm',
      userId: 'U_PM',
      botId: 'B_PM',
      accessToken: 'xoxb-pm',
      listenScope: 'all_joined',
      wakeup: { enabled: true, maxAutomatedHops: 2 },
    }).identity;
    const lead = upsertIdentityConfig({
      id: 'bot-lead',
      kind: 'bot',
      name: 'Lead',
      handle: 'lead',
      aliases: ['主控'],
      userId: 'U_LEAD',
      botId: 'B_LEAD',
      accessToken: 'xoxb-lead',
      listenScope: 'all_joined',
      wakeup: { enabled: true, maxAutomatedHops: 2 },
    }).identity;
    const cfg = upsertIdentityConfig({
      id: 'bot-coder',
      kind: 'bot',
      name: 'Coder',
      handle: 'coder',
      userId: 'U_CODER',
      botId: 'B_CODER',
      accessToken: 'xoxb-coder',
      listenScope: 'all_joined',
      wakeup: { enabled: true, maxAutomatedHops: 2 },
    }).config;

    db.upsertChannels([{ id: 'C_AGILE', name: 'agile-team', kind: 'public_channel', last_ts: '2000.000000' }]);
    for (const id of ['bot-pm', 'bot-lead', 'bot-coder']) {
      db.reconcileIdentityChannels(id, ['C_AGILE'], {
        baselineTsByChannel: new Map([['C_AGILE', '2000.000000']]),
      });
    }

    // 1. Human @PM in #agile-team wakes ONLY PM
    const rootTs = '2000.000001';
    db.upsertMessages([
      {
        channel_id: 'C_AGILE',
        ts: rootTs,
        user_id: 'U_HUMAN',
        user_name: 'Owner',
        text: '@PM 请收集导出 CSV 乱码需求',
        raw_json: JSON.stringify({ text: '<@U_PM> 请收集导出 CSV 乱码需求', user: 'U_HUMAN' }),
        source: 'poll',
      },
    ]);
    evaluateAndEnqueueIdentityInbox(db, cfg);
    assert.equal(db.listIdentityInbox('bot-pm').length, 1);
    assert.equal(db.listIdentityInbox('bot-lead').length, 0);
    assert.equal(db.listIdentityInbox('bot-coder').length, 0);

    // 2. PM replies in thread mentioning @主控 and @Coder -> translates to <@U_LEAD> & <@U_CODER>, stores res.message as raw_json, and cursor routing wakes BOTH Lead & Coder!
    const pmReply = await postMessageAsIdentity(db, cfg, pm, {
      channelId: 'C_AGILE',
      threadTs: rootTs,
      text: '@主控 @Coder 需求已澄清，请拆单并领取',
      source: 'agent_sent',
    });
    const pmRaw = JSON.parse(db.getMessage('C_AGILE', pmReply.ts).raw_json);
    assert.equal(pmRaw.text, '<@U_LEAD> <@U_CODER> 需求已澄清，请拆单并领取');
    assert.equal(pmRaw.bot_id, 'B_PM');

    evaluateAndEnqueueIdentityInbox(db, cfg);
    assert.equal(db.listIdentityInbox('bot-lead').length, 1);
    assert.equal(db.listIdentityInbox('bot-coder').length, 1);
    assert.equal(db.listIdentityInbox('bot-pm').length, 1, 'PM must ignore its own message');

    // 3. Lead replies mentioning @Coder -> hop count = 2 (pmReply + leadReply) <= maxAutomatedHops (2) -> still allowed!
    await postMessageAsIdentity(db, cfg, lead, {
      channelId: 'C_AGILE',
      threadTs: rootTs,
      text: '@Coder 请接 Issue #42',
      source: 'agent_sent',
    });
    evaluateAndEnqueueIdentityInbox(db, cfg);
    assert.equal(db.listIdentityInbox('bot-coder').length, 2);
    assert.equal(db.listIdentityInbox('bot-coder')[0].status, 'pending');

    // 4. Lead sends another automated message mentioning @Coder -> trailing automated count = 3 > maxAutomatedHops (2) -> blocked_hop_limit!
    await postMessageAsIdentity(db, cfg, lead, {
      channelId: 'C_AGILE',
      threadTs: rootTs,
      text: '@Coder 第3跳应触发熔断',
      source: 'agent_sent',
    });
    evaluateAndEnqueueIdentityInbox(db, cfg);
    const coderInboxAfterBreak = db.listIdentityInbox('bot-coder');
    assert.equal(coderInboxAfterBreak.length, 3);
    assert.equal(coderInboxAfterBreak[0].status, 'blocked_hop_limit');

    // 5. Human intervenes in the same thread -> trailing automated count resets so next bot reply wakes Coder again!
    seqTs += 1;
    db.upsertMessages([
      {
        channel_id: 'C_AGILE',
        ts: `2000.${String(seqTs).padStart(6, '0')}`,
        thread_ts: rootTs,
        user_id: 'U_HUMAN',
        user_name: 'Owner',
        text: '我已确认方案，继续',
        source: 'poll',
      },
    ]);
    await postMessageAsIdentity(db, cfg, lead, {
      channelId: 'C_AGILE',
      threadTs: rootTs,
      text: '@Coder 人工已放行，可以开工',
      source: 'agent_sent',
    });
    evaluateAndEnqueueIdentityInbox(db, cfg);
    assert.equal(db.listIdentityInbox('bot-coder')[0].status, 'pending');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('dual-channel delivery: live lease keeps pending_pane, expired lease with a bound session dispatches via agentapi', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-dual-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { dispatchOfflineInboxItems } = await import('../src/sidecar/realtime-sidecar.mjs');

  const db = openDatabase();
  try {
    const { config: cfg } = upsertIdentityConfig({
      id: 'bot-coder',
      kind: 'bot',
      name: 'Coder',
      userId: 'U_CODER',
      accessToken: 'xoxb-coder',
      target: { adapter: 'antigravity', sessionId: 'conv-coder-123' },
      wakeup: { enabled: true },
    });

    db.upsertChannels([{ id: 'C_AGILE', name: 'agile-team', kind: 'public_channel' }]);
    db.ensureIdentityChannel('bot-coder', 'C_AGILE');
    const ins = db.enqueueIdentityInbox({
      identityId: 'bot-coder',
      channelId: 'C_AGILE',
      ts: '3000.001',
      matchedRule: 'mention:@Coder',
      prompt: '[Slack -> @Coder] #agile-team | Lead\n@Coder 请修 bug\n\nref: identity=bot-coder channel=C_AGILE ts=3000.001',
      status: 'pending',
    });

    const execCalls = [];
    const mockExec = async (bin, args) => {
      execCalls.push({ bin, args });
      return { stdout: 'sent-ok', stderr: '' };
    };

    // 1. Live pane lease -> transitions to pending_pane without invoking agentapi
    const now = Date.now();
    db.claimIdentityLease('bot-coder', 'pane-coder', { nowMs: now });
    await dispatchOfflineInboxItems(db, cfg, { nowMs: now + 1000, execFn: mockExec });
    assert.equal(execCalls.length, 0);
    assert.equal(db.listIdentityInbox('bot-coder')[0].status, 'pending_pane');

    // 2. Lease expires (20s later) -> sidecar automatically dispatches via agentapi send-message --as-user
    await dispatchOfflineInboxItems(db, cfg, { nowMs: now + 20000, execFn: mockExec });
    assert.equal(execCalls.length, 1);
    assert.deepEqual(execCalls[0].args.slice(0, 3), ['send-message', '--as-user', 'conv-coder-123']);
    const finalItem = db.listIdentityInbox('bot-coder')[0];
    assert.equal(finalItem.id, ins.id);
    assert.equal(finalItem.status, 'sent');
    assert.equal(finalItem.delivery_mode, 'agentapi');
  } finally {
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('MCP stdio end-to-end: unbound fresh start, exclusive slack_bind_conversation, multi-identity guard, handshakePrompt, and manifest', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-mcp-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const { openDatabase } = await import('../src/shared/db.mjs');
  const testDb = openDatabase();

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'v3-mcp-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    // 1. Fresh open_slack_sidebar({}) returns stage='unbound'
    const openFresh = await rpc.request('tools/call', { name: 'open_slack_sidebar', arguments: {} });
    assert.equal(openFresh.structuredContent.stage, 'unbound');

    // 2. app_get_bot_manifest returns YAML and a prefilled manifest_json deep-link
    const manifestRes = await rpc.request('tools/call', {
      name: 'app_get_bot_manifest',
      arguments: { name: 'Agile PM' },
    });
    assert.ok(manifestRes.structuredContent.yaml.includes('Agile PM'));
    const createUrl = new URL(manifestRes.structuredContent.createAppUrl);
    assert.equal(createUrl.origin, 'https://api.slack.com');
    assert.equal(createUrl.pathname, '/apps');
    assert.equal(createUrl.searchParams.get('new_app'), '1');
    const decodedManifest = JSON.parse(createUrl.searchParams.get('manifest_json') || '{}');
    assert.equal(decodedManifest.display_information?.name, 'Agile PM');
    assert.equal(decodedManifest.features?.bot_user?.display_name, 'Agile PM');
    assert.ok(decodedManifest.oauth_config?.scopes?.bot?.includes('chat:write'));

    // 3. Seed two identities, test slack_list_identities, app_bind_pane_identity handshakePrompt, and exclusive slack_bind_conversation
    upsertIdentityConfig({
      id: 'bot-pm',
      kind: 'bot',
      name: 'PM',
      userId: 'U_PM',
      accessToken: 'xoxb-pm-mcp',
    });
    upsertIdentityConfig({
      id: 'bot-lead',
      kind: 'bot',
      name: 'Lead',
      userId: 'U_LEAD',
      accessToken: 'xoxb-lead-mcp',
    });

    const listRes = await rpc.request('tools/call', { name: 'slack_list_identities', arguments: {} });
    assert.equal(listRes.structuredContent.identities.length, 2);

    // Cached DMs alone must never activate a Bot panel.
    testDb.upsertChannels([
      {
        id: 'D_GHOST_DM',
        name: 'DM: Andy',
        kind: 'im',
        topic: '',
        is_member: true,
        unread_count: 0,
        last_ts: '0',
        team_id: 'T_TEST',
      },
    ]);
    testDb.upsertChannels([{ id: 'G_GHOST', name: 'old', kind: 'mpim' }]);
    testDb.reconcileIdentityChannels('bot-pm', ['D_GHOST_DM', 'G_GHOST'], { removeDeparted: false });

    const bindPm = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-pm', identityId: 'bot-pm' },
    });
    assert.equal(bindPm.structuredContent.bound, true);
    assert.equal(bindPm.structuredContent.stage, 'wait_channel');
    assert.deepEqual(bindPm.structuredContent.channels, []);
    assert.equal(bindPm.structuredContent.activeChannel, null);
    assert.ok(bindPm.structuredContent.handshakePrompt.includes('identityId="bot-pm"'));
    assert.ok(bindPm.structuredContent.handshakePrompt.includes('slack_bind_conversation'));

    // Now seed a real public channel on bot-pm; stage becomes active and prefers C_TEAM over ghost DM
    testDb.upsertChannels([
      {
        id: 'C_TEAM',
        name: 'team-dev',
        kind: 'public_channel',
        topic: '',
        is_member: true,
        unread_count: 0,
        last_ts: '0',
        team_id: 'T_TEST',
      },
    ]);
    testDb.reconcileIdentityChannels('bot-pm', ['D_GHOST_DM', 'C_TEAM'], { removeDeparted: false });
    const bindPmWithChannel = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-pm', identityId: 'bot-pm', force: true },
    });
    assert.equal(bindPmWithChannel.structuredContent.bound, true);
    assert.equal(bindPmWithChannel.structuredContent.stage, 'active');
    assert.equal(bindPmWithChannel.structuredContent.activeChannel?.id, 'C_TEAM');

    // Exclusive 1-to-1 conversation binding: binding conv-1 to bot-lead clears conv-1 from bot-pm
    await rpc.request('tools/call', {
      name: 'slack_bind_conversation',
      arguments: { identityId: 'bot-pm', conversationId: 'conv-1' },
    });
    await rpc.request('tools/call', {
      name: 'slack_bind_conversation',
      arguments: { identityId: 'bot-lead', conversationId: 'conv-1' },
    });
    const listAfterBind = await rpc.request('tools/call', { name: 'slack_list_identities', arguments: {} });
    const pmAfter = listAfterBind.structuredContent.identities.find((i) => i.id === 'bot-pm');
    const leadAfter = listAfterBind.structuredContent.identities.find((i) => i.id === 'bot-lead');
    assert.equal(pmAfter.target.sessionId, '');
    assert.equal(leadAfter.target.sessionId, 'conv-1');

    // 4. Calling slack_send_message without identityId when multiple identities exist MUST return isError: true
    const ambiguousSend = await rpc.request('tools/call', {
      name: 'slack_send_message',
      arguments: { channelId: 'C_ANY', text: 'hello' },
    });
    assert.equal(ambiguousSend.isError, true);

    // 5. Reject non-English name and guard duplicate Bot name in app_create_bot_via_factory (before requiring factory credentials)
    const zhRes = await rpc.request('tools/call', {
      name: 'app_create_bot_via_factory',
      arguments: { paneId: 'pane-zh', name: '主控' },
    });
    assert.equal(zhRes.isError, true);

    const dupRes = await rpc.request('tools/call', {
      name: 'app_create_bot_via_factory',
      arguments: { paneId: 'pane-dup', name: '  @lead  ' },
    });
    assert.equal(Boolean(dupRes.isError), false);
    assert.equal(dupRes.structuredContent.duplicate, true);
    assert.equal(dupRes.structuredContent.existingIdentity?.id, 'bot-lead');

    // 6. app_unbind_pane_identity preserves target.sessionId unless clearBoundConversation is true for holder pane
    await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-lead', identityId: 'bot-lead' },
    });
    const nonHolderUnbind = await rpc.request('tools/call', {
      name: 'app_unbind_pane_identity',
      arguments: { paneId: 'pane-other', identityId: 'bot-lead', clearBoundConversation: true },
    });
    const leadAfterNonHolder = nonHolderUnbind.structuredContent.identities.find(
      (i) => i.id === 'bot-lead'
    );
    assert.equal(leadAfterNonHolder?.target.sessionId, 'conv-1');
    assert.equal(leadAfterNonHolder?.lease?.active, true);
    assert.equal(leadAfterNonHolder?.lease?.pane_id, 'pane-lead');

    const defaultUnbind = await rpc.request('tools/call', {
      name: 'app_unbind_pane_identity',
      arguments: { paneId: 'pane-lead', identityId: 'bot-lead' },
    });
    const leadAfterDefaultUnbind = defaultUnbind.structuredContent.identities.find(
      (i) => i.id === 'bot-lead'
    );
    assert.equal(Boolean(leadAfterDefaultUnbind?.lease?.active), false);
    assert.equal(leadAfterDefaultUnbind?.target.sessionId, 'conv-1');

    await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-lead', identityId: 'bot-lead' },
    });
    const clearUnbind = await rpc.request('tools/call', {
      name: 'app_unbind_pane_identity',
      arguments: { paneId: 'pane-lead', identityId: 'bot-lead', clearBoundConversation: true },
    });
    const leadAfterClearUnbind = clearUnbind.structuredContent.identities.find(
      (i) => i.id === 'bot-lead'
    );
    assert.equal(Boolean(leadAfterClearUnbind?.lease?.active), false);
    assert.equal(leadAfterClearUnbind?.target.sessionId, '');
  } finally {
    testDb.close();
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('listPublicChannelsForIdentity & joinPublicChannelAsIdentity handle sorting and missing_scope', async () => {
  const tmpData = makeTempDir('slack-sidebar-v3-pubchan-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { listPublicChannelsForIdentity, joinPublicChannelAsIdentity } = await import(
    '../src/shared/slack-api.mjs'
  );
  const db = openDatabase();
  const origFetch = globalThis.fetch;

  try {
    const identity = {
      id: 'bot-lead-pub',
      kind: 'bot',
      name: 'Lead',
      teamId: 'T1',
      accessToken: 'xoxb-pub-test',
    };

    db.upsertChannels([
      {
        id: 'C_JOINED',
        name: 'already-joined',
        kind: 'public_channel',
        topic: '',
        is_member: true,
        unread_count: 0,
        last_ts: '0',
        team_id: 'T1',
      },
    ]);
    db.reconcileIdentityChannels(identity.id, ['C_JOINED'], { removeDeparted: false });

    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.includes('/conversations.list')) {
        return new Response(
          JSON.stringify({
            ok: true,
            channels: [
              { id: 'C_JOINED', name: 'already-joined', is_member: true, num_members: 4 },
              { id: 'C_BETA', name: 'beta-room', is_member: false, num_members: 2 },
              { id: 'C_ALPHA', name: 'alpha-room', is_member: false, num_members: 7 },
            ],
            response_metadata: { next_cursor: '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (target.includes('/conversations.join')) {
        const payload = JSON.parse(String(init?.body || '{}'));
        if (payload.channel === 'C_ALPHA') {
          return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ ok: true, channel: { id: payload.channel, name: 'beta-room' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${target}`);
    };

    const listRes = await listPublicChannelsForIdentity(db, identity);
    assert.deepEqual(
      listRes.channels.map((c) => `${c.id}:${c.isMember}`),
      ['C_ALPHA:false', 'C_BETA:false', 'C_JOINED:true']
    );

    const missingRes = await joinPublicChannelAsIdentity(db, identity, 'C_ALPHA');
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.missingScope, true);

    const joinRes = await joinPublicChannelAsIdentity(db, identity, 'C_BETA');
    assert.equal(joinRes.ok, true);
    assert.equal(joinRes.channelId, 'C_BETA');
    assert.equal(joinRes.channelName, 'beta-room');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('leaveChannelAsIdentity leaves, counts not_in_channel as left, and keeps a channel Slack refuses', async () => {
  const tmpData = makeTempDir('slack-sidebar-leave-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { leaveChannelAsIdentity } = await import('../src/shared/slack-api.mjs');
  const db = openDatabase();
  const origFetch = globalThis.fetch;

  try {
    const identity = { id: 'bot-leave', kind: 'bot', name: 'Lead', teamId: 'T1', accessToken: 'xoxb-leave-test' };
    const ids = ['C_GONE', 'C_STALE', 'C_GENERAL', 'C_SCOPE', 'C_ODD'];
    db.upsertChannels(ids.map((id) => ({
      id, name: id.toLowerCase(), kind: 'public_channel', topic: '', is_member: true, unread_count: 0, last_ts: '0', team_id: 'T1',
    })));
    db.reconcileIdentityChannels(identity.id, ids, { removeDeparted: false });

    const answers = {
      C_GONE: { ok: true },
      // Slack's documented answer when the identity was not in the channel.
      C_STALE: { ok: false, not_in_channel: true },
      C_GENERAL: { ok: false, error: 'cant_leave_general' },
      C_SCOPE: { ok: false, error: 'missing_scope' },
      C_ODD: { ok: false, error: 'channel_not_found' },
    };
    const sent = [];
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (!target.endsWith('/conversations.leave')) throw new Error(`Unexpected URL: ${target}`);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.headers?.Authorization, 'Bearer xoxb-leave-test');
      const { channel } = JSON.parse(String(init?.body || '{}'));
      sent.push(channel);
      return Response.json(answers[channel]);
    };

    assert.deepEqual(await leaveChannelAsIdentity(db, identity, 'C_GONE'), { ok: true, channelId: 'C_GONE' });
    assert.deepEqual(await leaveChannelAsIdentity(db, identity, 'C_STALE'), { ok: true, channelId: 'C_STALE' });

    const general = await leaveChannelAsIdentity(db, identity, 'C_GENERAL');
    assert.equal(general.ok, false);
    assert.equal(general.missingScope, false);
    assert.equal(general.message, 'Slack 不允许退出全员频道。');

    const scope = await leaveChannelAsIdentity(db, identity, 'C_SCOPE');
    assert.equal(scope.ok, false);
    assert.equal(scope.missingScope, true);

    await assert.rejects(() => leaveChannelAsIdentity(db, identity, 'C_ODD'), /channel_not_found/);

    assert.deepEqual(sent, ids);
    assert.equal(db.getIdentityChannel(identity.id, 'C_GONE'), null);
    assert.equal(db.getIdentityChannel(identity.id, 'C_STALE'), null);
    for (const kept of ['C_GENERAL', 'C_SCOPE', 'C_ODD']) {
      assert.ok(db.getIdentityChannel(identity.id, kept), kept);
    }
  } finally {
    globalThis.fetch = origFetch;
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Host Adapter UI metadata merging & custom adapter extensibility', async () => {
  const {
    buildMergedUiToolMeta,
    registerHostAdapter,
    unregisterHostAdapter,
    listHostAdapterIds,
  } = await import('../src/hosts/index.mjs');

  const meta = buildMergedUiToolMeta('ui://slack-sidebar/app.html', 'Slack');
  assert.equal(meta.ui.resourceUri, 'ui://slack-sidebar/app.html');
  assert.deepEqual(meta['com.google.antigravity/ui'], {
    entrypoints: [
      { type: 'aux_pane', title: 'Slack' },
      { type: 'global', title: 'Slack' },
    ],
  });
  assert.deepEqual(meta['openai/ui'], {
    entrypoints: [{ type: 'thread' }, { type: 'global' }],
  });

  // Register a custom adapter cleanly without touching registry source
  registerHostAdapter({
    id: 'custom-agent',
    label: 'Custom Agent',
    pollMode: 'embedded',
    deliveryMode: 'custom-agent',
    capabilities: { autoCreateSession: true },
    buildUiToolMeta: (_uri, title) => ({
      ui: { resourceUri: 'ui://should-not-override' },
      'com.example/ui': { panel: title },
    }),
    resolveBinary: () => ({ bin: 'custom-cli', found: true, source: 'test' }),
    buildInvocation: (_ident, item, { bin }) => ({
      command: bin,
      args: ['run'],
      cwd: undefined,
      stdin: item.prompt,
      timeoutMs: 5000,
    }),
    parseOutput: () => ({ sessionId: 'cust-1', detail: 'ok' }),
  });

  try {
    assert.ok(listHostAdapterIds().includes('custom-agent'));
    const extended = buildMergedUiToolMeta('ui://slack-sidebar/app.html', 'Slack');
    assert.equal(extended.ui.resourceUri, 'ui://slack-sidebar/app.html');
    assert.deepEqual(extended['com.example/ui'], { panel: 'Slack' });
  } finally {
    unregisterHostAdapter('custom-agent');
  }
  assert.equal(listHostAdapterIds().includes('custom-agent'), false);
});

test('Host Adapter session removal, and scoped exclusive binding', async () => {
  const tmpData = makeTempDir('slack-sidebar-host-cfg-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { loadConfig, upsertIdentityConfig } = await import('../src/shared/config.mjs');

  try {
    const { identity: first } = upsertIdentityConfig({
      id: 'bot-a', kind: 'bot', name: 'Alpha', target: { sessionId: 'session-1' },
    });
    assert.equal(first.target.adapter, 'antigravity');
    assert.equal(first.target.sessionId, 'session-1');
    assert.equal('boundConversationId' in first, false);

    // 2. Switching to codex auto-enables autoCreateSession unless overridden
    const resCodex = upsertIdentityConfig({
      id: 'bot-coder',
      kind: 'bot',
      name: 'Coder',
      userId: 'U_CODER',
      accessToken: 'xoxb-coder',
      target: {
        adapter: 'codex',
        sessionId: 'shared-1',
        cwd: '/tmp/repo-a',
      },
    });
    assert.equal(resCodex.identity.target.adapter, 'codex');
    assert.equal(resCodex.identity.target.autoCreateSession, true);

    // 3. Another identity on antigravity binding 'shared-1' does NOT clear codex's 'shared-1'
    upsertIdentityConfig(
      {
        id: 'bot-lead',
        kind: 'bot',
        name: 'Lead',
        userId: 'U_LEAD',
        accessToken: 'xoxb-lead',
        target: { adapter: 'antigravity', sessionId: 'shared-1' },
      },
      { exclusiveConversationBinding: true }
    );
    const afterDiffAdapter = loadConfig();
    assert.equal(
      afterDiffAdapter.identities.find((i) => i.id === 'bot-coder').target.sessionId,
      'shared-1'
    );
    assert.equal(
      afterDiffAdapter.identities.find((i) => i.id === 'bot-lead').target.sessionId,
      'shared-1'
    );

    // 4. Same-adapter (codex) exclusive binding DOES clear previous holder
    upsertIdentityConfig(
      {
        id: 'bot-pm',
        kind: 'bot',
        name: 'PM',
        userId: 'U_PM',
        accessToken: 'xoxb-pm',
        target: { adapter: 'codex', sessionId: 'shared-1' },
      },
      { exclusiveConversationBinding: true }
    );
    const afterSameAdapter = loadConfig();
    assert.equal(afterSameAdapter.identities.find((i) => i.id === 'bot-coder').target.sessionId, '');
    assert.equal(afterSameAdapter.identities.find((i) => i.id === 'bot-coder').target.sessionId, '');
    assert.equal(afterSameAdapter.identities.find((i) => i.id === 'bot-pm').target.sessionId, 'shared-1');

    // 5. clearBoundConversation clears sessionId while preserving adapter and cwd
    const afterClear = upsertIdentityConfig({
      id: 'bot-coder',
      target: { sessionId: '' },
    });
    assert.equal(afterClear.identity.target.sessionId, '');
    assert.equal(afterClear.identity.target.adapter, 'codex');
    assert.equal(afterClear.identity.target.cwd, '/tmp/repo-a');
  } finally {
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Claude Code adapter resolves the newest bundle in any desktop profile, builds flags + stdin, and parses JSON output', async () => {
  const tmpHome = makeTempDir('slack-sidebar-claude-home-');
  const { getHostAdapter, findClaudeDesktopBinary } = await import('../src/hosts/index.mjs');
  const claudeCodeAdapter = getHostAdapter('claude-code');

  try {
    const support = path.join(tmpHome, 'Library', 'Application Support');
    const bundle = (profile, version) => {
      const bin = path.join(support, profile, 'claude-code', version, 'hash', 'claude.app', 'Contents', 'MacOS', 'claude');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, '#!/bin/sh\necho claude\n', { mode: 0o755 });
      return bin;
    };
    bundle('Claude', '2.1.40');
    const ver330 = bundle('Claude', '2.1.330');
    assert.equal(findClaudeDesktopBinary(tmpHome), ver330);

    // Every desktop profile downloads its own Claude Code: the newest wins.
    bundle('Claude-7', '2.1.345');
    const profile5 = bundle('Claude-5', '2.1.345');
    bundle('Claude-3', '2.1.334');
    assert.equal(findClaudeDesktopBinary(tmpHome), profile5);

    // A version folder without a binary is an unfinished download.
    fs.mkdirSync(path.join(support, 'Claude-8', 'claude-code', '2.1.400', 'hash'), { recursive: true });
    assert.equal(findClaudeDesktopBinary(tmpHome), profile5);

    // On a tie the default profile wins.
    const newest = bundle('Claude', '2.1.345');
    assert.equal(findClaudeDesktopBinary(tmpHome), newest);

    const resolved = claudeCodeAdapter.resolveBinary('', { homeDir: tmpHome, env: { PATH: '' } });
    assert.equal(resolved.found, true);
    assert.equal(resolved.source, 'claude_desktop_bundle');
    assert.equal(resolved.bin, newest);

    const invNew = claudeCodeAdapter.buildInvocation(
      {
        id: 'bot-pm',
        target: {
          adapter: 'claude-code',
          sessionId: '',
          cwd: tmpHome,
          permissionMode: 'dontAsk',
          allowedTools: ['mcp__slack__slack_read_messages', 'mcp__slack__slack_send_message'],
          model: 'sonnet',
        },
      },
      { prompt: '--leading-dashes prompt' },
      { bin: ver330 }
    );
    assert.equal(invNew.args.includes('--resume'), false);
    assert.deepEqual(invNew.args.slice(0, 3), ['-p', '--output-format', 'json']);
    assert.ok(invNew.args.includes('--permission-mode'));
    assert.equal(invNew.args.includes('--mcp-config'), false);
    // Nobody can click during `claude -p`, so reading Slack and posting are allowed up front, next to the
    // person's own list. Nothing else is, and plan mode gets no posting.
    const slackTool = (name) => `mcp__plugin_slack-sidebar_slack-sidebar__${name}`;
    const readTools = ['slack_read_messages', 'slack_read_thread', 'slack_read_file', 'slack_search_messages'].map(slackTool);
    const sendTool = slackTool('slack_send_message');
    const allowedAt = invNew.args.indexOf('--allowedTools');
    assert.deepEqual(invNew.args.slice(allowedAt), [
      '--allowedTools', 'mcp__slack__slack_read_messages', 'mcp__slack__slack_send_message', ...readTools, sendTool,
      '--model', 'sonnet',
    ]);
    const claudeArgs = (target) => claudeCodeAdapter.buildInvocation({ id: 'bot-pm', target }, { prompt: 'hi' }, { bin: ver330 }).args;
    assert.deepEqual(claudeArgs({ sessionId: 's1' }), [
      '-p', '--output-format', 'json', '--resume', 's1', '--permission-mode', 'dontAsk', '--allowedTools', ...readTools, sendTool,
    ]);
    const planArgs = claudeArgs({ sessionId: 's1', permissionMode: 'plan' });
    assert.deepEqual(planArgs.slice(planArgs.indexOf('--allowedTools')), ['--allowedTools', ...readTools]);
    assert.equal(invNew.stdin, '--leading-dashes prompt');
    assert.equal(invNew.cwd, tmpHome);

    const invResume = claudeCodeAdapter.buildInvocation(
      {
        id: 'bot-pm',
        target: {
          adapter: 'claude-code',
          sessionId: 'sess-claude-7',
          permissionMode: 'acceptEdits',
        },
      },
      { prompt: 'follow up' },
      { bin: ver330 }
    );
    const resumeIdx = invResume.args.indexOf('--resume');
    assert.notEqual(resumeIdx, -1);
    assert.equal(invResume.args[resumeIdx + 1], 'sess-claude-7');

    const parsed = claudeCodeAdapter.parseOutput(
      JSON.stringify({ session_id: 'sess-claude-99', result: 'Replied to Slack', is_error: false }),
      ''
    );
    assert.equal(parsed.sessionId, 'sess-claude-99');
    assert.equal(parsed.detail, 'Replied to Slack');

    assert.throws(
      () =>
        claudeCodeAdapter.parseOutput(
          JSON.stringify({ is_error: true, result: 'Permission denied' }),
          ''
        ),
      /Permission denied/
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Codex resumes a thread in a folder Codex trusts without the Git repository check', async (t) => {
  const { codexAdapter, isTrustedCodexDirectory } = await import('../src/hosts/codex.mjs');
  const codexHome = makeTempDir('slack-sidebar-codex-home-');
  const trusted = makeTempDir('slack-sidebar-trusted-');
  const plain = makeTempDir('slack-sidebar-untrusted-');
  t.after(() => {
    for (const dir of [codexHome, trusted, plain]) fs.rmSync(dir, { recursive: true, force: true });
  });
  // Codex writes the folder's real path; a temp folder may sit behind a link.
  fs.writeFileSync(path.join(codexHome, 'config.toml'), [
    `[projects.${JSON.stringify(fs.realpathSync(trusted))}]`,
    'trust_level = "trusted"',
    `[projects.${JSON.stringify(fs.realpathSync(plain))}]`,
    'trust_level = "untrusted"',
  ].join('\n'));
  const env = { CODEX_HOME: codexHome };
  assert.equal(isTrustedCodexDirectory(trusted, { env }), true);
  assert.equal(isTrustedCodexDirectory(plain, { env }), false);
  assert.equal(isTrustedCodexDirectory('', { env }), false);
  assert.equal(isTrustedCodexDirectory(trusted, { env: { CODEX_HOME: path.join(codexHome, 'missing') } }), false);

  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const resume = (cwd, extra = {}) => codexAdapter.buildInvocation(
      { id: 'bot-test', target: { adapter: 'codex', sessionId: '01a279d1-2d2b-7d62-9025-f1880ba57820', cwd, ...extra } },
      { prompt: 'hi' },
      { bin: '/usr/local/bin/codex' }
    ).args;
    assert.ok(resume(trusted).includes('--skip-git-repo-check'));
    assert.ok(!resume(plain).includes('--skip-git-repo-check'));
    // The person's own switch still applies anywhere.
    assert.ok(resume(plain, { skipGitRepoCheck: true }).includes('--skip-git-repo-check'));
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});

// `codex exec` cancels every approval. Without this setting a wakeup could never answer in Slack.
test('a Codex wakeup may post to Slack without an approval, unless the person saved a rule', async () => {
  const { codexAdapter } = await import('../src/hosts/index.mjs');
  const { allowSlackPosts } = await import('../src/hosts/codex.mjs');
  const codexHome = makeTempDir('slack-sidebar-codex-allow-');
  const config = path.join(codexHome, 'config.toml');
  const env = { CODEX_HOME: codexHome };
  // Bare on purpose: Codex reads `"slack-sidebar@..."` as a name with quotes in it and ignores the setting.
  const tool = 'mcp_servers.slack-sidebar.tools.slack_send_message';
  const allow = ['-c', `plugins.slack-sidebar@slack-sidebar-local.${tool}.approval_mode="approve"`];
  assert.deepEqual(allowSlackPosts({ env }), allow);
  assert.deepEqual(
    allowSlackPosts({ env: { ...env, SLACK_SIDEBAR_PLUGIN_ID: 'slack-sidebar@team' } }),
    ['-c', `plugins.slack-sidebar@team.${tool}.approval_mode="approve"`]
  );
  assert.deepEqual(allowSlackPosts({ env: { ...env, SLACK_SIDEBAR_PLUGIN_ID: 'slack-sidebar@a.b' } }), []);

  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const args = (target) => codexAdapter.buildInvocation(
      { id: 'bot', target: { adapter: 'codex', ...target } }, { prompt: 'hi' }, { bin: 'codex' }
    ).args;
    assert.deepEqual(args({ sessionId: 'bound' }), ['exec', '--json', 'resume', ...allow, 'bound', '-']);
    // The person's own arguments come later, so they still decide.
    assert.deepEqual(args({ extraArgs: ['-c', 'x=1'] }), ['exec', '--json', '-s', 'workspace-write', ...allow, '-c', 'x=1', '-']);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }

  fs.writeFileSync(config, `[plugins."slack-sidebar@slack-sidebar-local".${tool}]\napproval_mode = "prompt"\n`);
  assert.deepEqual(allowSlackPosts({ env }), []);
});

test('Codex adapter builds verified 0.176+ flags without --full-auto and parses JSONL events', async () => {
  const { codexAdapter } = await import('../src/hosts/index.mjs');

  const invNew = codexAdapter.buildInvocation(
    {
      id: 'bot-coder',
      target: {
        adapter: 'codex',
        sessionId: '',
        cwd: '/tmp',
        sandbox: 'workspace-write',
        model: 'gpt-5-codex',
        trust: true,
        skipGitRepoCheck: true,
        approveForMe: true,
      },
    },
    { prompt: 'fix issue' },
    { bin: '/usr/local/bin/codex' }
  );
  assert.equal(invNew.args.includes('--full-auto'), false);
  assert.equal(invNew.args[0], 'exec');
  assert.equal(invNew.args[1], '--json');
  assert.ok(invNew.args.includes('-s'));
  assert.ok(invNew.args.includes('workspace-write'));
  assert.ok(invNew.args.includes('-C'));
  assert.equal(invNew.args[invNew.args.length - 1], '-');
  assert.equal(invNew.stdin, 'fix issue');

  const invResume = codexAdapter.buildInvocation(
    {
      id: 'bot-coder',
      target: {
        adapter: 'codex',
        sessionId: '019dd4bf-0929-7ea0-b227-1f51085e7d71',
        cwd: '/tmp',
        sandbox: 'workspace-write',
        trust: true,
      },
    },
    { prompt: 'run tests' },
    { bin: '/usr/local/bin/codex' }
  );
  assert.equal(invResume.args.includes('--full-auto'), false);
  assert.equal(invResume.args.includes('-s'), false);
  assert.equal(invResume.args.includes('-C'), false);
  assert.equal(invResume.args[0], 'exec');
  assert.equal(invResume.args[1], '--json');
  assert.equal(invResume.args[2], 'resume');
  assert.equal(invResume.args[invResume.args.length - 2], '019dd4bf-0929-7ea0-b227-1f51085e7d71');
  assert.equal(invResume.args[invResume.args.length - 1], '-');
  assert.equal(invResume.cwd, '/tmp');

  const parsed = codexAdapter.parseOutput(
    [
      '{"type":"thread.started","thread_id":"019dd4bf-new"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"All tests passed"}}',
      '{"type":"turn.completed"}',
    ].join('\n'),
    ''
  );
  assert.equal(parsed.sessionId, '019dd4bf-new');
  assert.equal(parsed.detail, 'All tests passed');
  assert.throws(() => codexAdapter.parseOutput('{"type":"thread.started","thread_id":"abc"}', '', 'abc'), /完成回执/);
  assert.throws(() => codexAdapter.parseOutput(
    '{"type":"thread.started","thread_id":"other"}\n{"type":"turn.completed"}', '', 'abc'
  ), /绑定不符/);

  assert.throws(
    () =>
      codexAdapter.parseOutput(
        '{"type":"turn.failed","error":{"message":"Sandbox denied"}}',
        ''
      ),
    /Sandbox denied/
  );
});

test('Codex only queues an explicit writer conflict for the bound thread before a turn starts', async () => {
  const { queueIfCodexBusy } = await import('../src/hosts/codex-thread.mjs');
  const opts = { bin: 'must-not-run', target: { sessionId: 'bound' } };
  const stderr = 'thread/resume failed: thread bound already has an active writer';
  for (const err of [
    { stderr: 'not inside a trusted directory' },
    { stderr: stderr.replace('bound', 'another') },
    { stderr, timedOut: true },
    { stderr, aborted: true },
    { stderr, stdout: '{"type":"turn.started"}' },
  ]) {
    await assert.rejects(queueIfCodexBusy(err, opts), e => e === err);
  }
});

test('Codex resolves the bound project and dispatches once even when a hidden pane keeps polling', async (t) => {
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { dispatchOfflineInboxItems } = await import('../src/sidecar/realtime-sidecar.mjs');
  const { allowSlackPosts } = await import('../src/hosts/codex.mjs');
  const { readCodexThreadDirectory } = await import('../src/hosts/codex-thread.mjs');
  const { normalizeIdentity } = await import('../src/shared/config.mjs');
  const project = fs.realpathSync(makeTempDir('sidebar-codex-project-'));
  const db = openDatabase(':memory:');
  t.after(() => { db.close(); fs.rmSync(project, { recursive: true, force: true }); });
  const bin = path.join(project, 'codex');
  fs.writeFileSync(bin, `#!${process.execPath}
const {createInterface} = require('node:readline');
if (process.argv[2] !== 'app-server') process.exit(1);
createInterface({input:process.stdin}).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') console.log(JSON.stringify({id:1,result:{}}));
  if (req.method === 'thread/read' && req.params.includeTurns === false) {
    const cwd = req.params.threadId === 'bound' ? __dirname : '.';
    console.log(JSON.stringify({id:2, result:{thread:{id:'bound',cwd}}}));
  }
});
`, {mode:0o755});
  await assert.rejects(readCodexThreadDirectory(bin, 'wrong'), /项目目录/);
  const identity = normalizeIdentity({ id: 'bot', kind: 'bot', target: { adapter: 'codex', sessionId: 'bound', bin } });
  const cfg = { identities: [identity] };
  db.upsertChannels([{ id: 'C1', name: 'test', kind: 'private_channel' }]);
  db.ensureIdentityChannel('bot', 'C1');
  const now = Date.now();
  db.claimIdentityLease('bot', 'pane', { nowMs: now });
  const event = db.enqueueIdentityInbox({ identityId: 'bot', channelId: 'C1', ts: '100.001',
    matchedRule: 'mention', prompt: 'mention', nowMs: now });
  const calls = [];
  const execFn = async (command, args, opts) => {
    calls.push({ command, args, opts });
    return { stdout: '{"type":"thread.started","thread_id":"bound"}\n{"type":"turn.completed"}\n' };
  };
  await dispatchOfflineInboxItems(db, cfg, { execFn, nowMs: now + 1000 });
  assert.equal(calls.length, 1);
  db.touchIdentityLease('bot', 'pane', { nowMs: now + 14000 });
  await dispatchOfflineInboxItems(db, cfg, { execFn, nowMs: now + 16000 });
  await dispatchOfflineInboxItems(db, cfg, { execFn, nowMs: now + 17000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.cwd, project);
  assert.deepEqual(calls[0].args, ['exec', '--json', 'resume', ...allowSlackPosts(), 'bound', '-']);
  assert.equal(calls[0].opts.stdin, 'mention');
  assert.equal(db.listIdentityInbox('bot')[0].status, 'sent');
  assert.equal(db.tryClaimInboxItem(event.id, { deliveryMode: 'pane', paneId: 'pane' }), false);
});

test('Multi-host async dispatch: fake executable session persistence, same-identity FIFO, shared-session lock, concurrency, and claim heartbeat', async () => {
  const tmpData = makeTempDir('slack-sidebar-multi-dispatch-');
  const tmpBin = makeTempDir('slack-sidebar-fake-bins-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { loadConfig, upsertIdentityConfig } = await import('../src/shared/config.mjs');
  const {
    createDispatchCoordinator,
    dispatchOfflineInboxItems,
  } = await import('../src/sidecar/realtime-sidecar.mjs');

  const db = openDatabase();
  try {
    const fakeClaude = path.join(tmpBin, 'claude');
    const fakeCodex = path.join(tmpBin, 'codex');
    const logFile = path.join(tmpData, 'exec-events.log');

    fs.writeFileSync(
      fakeClaude,
      `#!${process.execPath}
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const hasResume = process.argv.includes('--resume');
fs.appendFileSync(${JSON.stringify(logFile)}, 'claude:start:' + (hasResume ? 'resume' : 'new') + '\\n');
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'claude:end\\n');
  console.log(JSON.stringify({ session_id: 'claude-sess-auto-1', result: 'claude ok ' + stdin.slice(0, 12), is_error: false }));
}, 140);
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      fakeCodex,
      `#!${process.execPath}
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const tag = stdin.includes('item-A') ? 'A' : stdin.includes('item-B') ? 'B' : 'C';
fs.appendFileSync(${JSON.stringify(logFile)}, 'codex:start:' + tag + '\\n');
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(logFile)}, 'codex:end:' + tag + '\\n');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-shared' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex done ' + tag } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}, 90);
`,
      { mode: 0o755 }
    );

    upsertIdentityConfig({
      id: 'bot-pm',
      kind: 'bot',
      name: 'PM',
      userId: 'U_PM',
      accessToken: 'xoxb-pm',
      target: {
        adapter: 'claude-code',
        bin: fakeClaude,
        cwd: tmpData,
        autoCreateSession: true,
      },
      wakeup: { enabled: true },
    });

    upsertIdentityConfig({
      id: 'bot-coder-a',
      kind: 'bot',
      name: 'CoderA',
      userId: 'U_CA',
      accessToken: 'xoxb-ca',
      target: {
        adapter: 'codex',
        bin: fakeCodex,
        sessionId: 'codex-thread-shared',
        cwd: tmpData,
      },
      wakeup: { enabled: true },
    });

    upsertIdentityConfig({
      id: 'bot-coder-b',
      kind: 'bot',
      name: 'CoderB',
      userId: 'U_CB',
      accessToken: 'xoxb-cb',
      target: {
        adapter: 'codex',
        bin: fakeCodex,
        sessionId: 'codex-thread-shared',
        cwd: tmpData,
      },
      wakeup: { enabled: true },
    });

    db.upsertChannels([{ id: 'C1', name: 'team', kind: 'public_channel' }]);
    for (const id of ['bot-pm', 'bot-coder-a', 'bot-coder-b']) db.ensureIdentityChannel(id, 'C1');
    const itemPm1 = db.enqueueIdentityInbox({
      identityId: 'bot-pm',
      channelId: 'C1',
      ts: '100.001',
      matchedRule: 'mention:@PM',
      prompt: 'pm-first',
      status: 'pending',
    });
    const itemPm2 = db.enqueueIdentityInbox({
      identityId: 'bot-pm',
      channelId: 'C1',
      ts: '100.002',
      matchedRule: 'mention:@PM',
      prompt: 'pm-second',
      status: 'pending',
    });
    const itemCodexA = db.enqueueIdentityInbox({
      identityId: 'bot-coder-a',
      channelId: 'C1',
      ts: '100.003',
      matchedRule: 'mention:@CoderA',
      prompt: 'item-A',
      status: 'pending',
    });
    const itemCodexB = db.enqueueIdentityInbox({
      identityId: 'bot-coder-b',
      channelId: 'C1',
      ts: '100.004',
      matchedRule: 'mention:@CoderB',
      prompt: 'item-B',
      status: 'pending',
    });

    const coordinator = createDispatchCoordinator();
    const startNow = Date.now() - 4900;
    const p1 = dispatchOfflineInboxItems(db, loadConfig(), {
      nowMs: startNow,
      coordinator,
      awaitCompletion: true,
      claimHeartbeatMs: 30,
    });

    // While in flight (~75ms in), heartbeat must keep claimed_at fresh so stale reclaim returns 0
    await new Promise((r) => setTimeout(r, 75));
    assert.equal(db.reclaimStaleInboxClaims(5000, startNow + 5020), 0);

    const res1 = await p1;
    // bot-pm (1st item) + bot-coder-a run concurrently (launched=2); itemPm2 & itemCodexB deferred!
    assert.equal(res1.launched, 2);
    assert.equal(res1.dispatched, 2);
    assert.equal(res1.deferred, 2);

    // Claude auto-created session_id must be persisted back to config.json
    const updatedCfg = loadConfig();
    assert.equal(
      updatedCfg.identities.find((i) => i.id === 'bot-pm').target.sessionId,
      'claude-sess-auto-1'
    );

    // Second tick dispatches deferred items using persisted claude session_id (--resume)
    const res2 = await dispatchOfflineInboxItems(db, updatedCfg, {
      nowMs: Date.now(),
      coordinator,
      awaitCompletion: true,
      claimHeartbeatMs: 30,
    });
    assert.equal(res2.launched, 2);
    assert.equal(res2.dispatched, 2);

    const events = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    // Both item-A and item-B did NOT overlap on shared session, and first claude was 'new' while second was 'resume'
    assert.ok(events.includes('claude:start:new'));
    assert.ok(events.includes('claude:start:resume'));
    assert.ok(events.indexOf('codex:end:A') < events.indexOf('codex:start:B'));
    // First dispatch launched claude & codex A before either ended
    assert.ok(events.slice(0, 2).every((e) => e.includes(':start:')));

    const allInbox = [
      ...db.listIdentityInbox('bot-pm'),
      ...db.listIdentityInbox('bot-coder-a'),
      ...db.listIdentityInbox('bot-coder-b'),
    ];
    for (const row of [itemPm1.id, itemPm2.id, itemCodexA.id, itemCodexB.id]) {
      assert.equal(allInbox.find((r) => r.id === row)?.status, 'sent');
    }
  } finally {
    db.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('MCP stdio open_slack_sidebar exposes merged UI _meta and slack_bind_conversation restricts fields safely', async () => {
  const tmpData = makeTempDir('slack-sidebar-mcp-host-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SLACK_SIDEBAR_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { loadConfig, upsertIdentityConfig } = await import('../src/shared/config.mjs');

  try {
    await rpc.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'host-meta-test', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized', {});

    const listTools = await rpc.request('tools/list', {});
    const openTool = listTools.tools.find((t) => t.name === 'open_slack_sidebar');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://slack-sidebar/app.html');
    assert.equal(openTool._meta['openai/ui'], undefined);
    assert.equal(openTool.title, 'Slack Sidebar App');
    assert.deepEqual(openTool._meta['com.google.antigravity/ui'], {
      entrypoints: [
        { type: 'aux_pane', title: 'Slack Sidebar App' },
        { type: 'global', title: 'Slack Sidebar App' },
      ],
    });

    upsertIdentityConfig({
      id: 'bot-coder',
      kind: 'bot',
      name: 'Coder',
      userId: 'U_CODER',
      accessToken: 'xoxb-coder-test',
      target: {
        adapter: 'antigravity',
        cwd: '/safe/repo',
        bin: '/safe/bin/codex',
        sandbox: 'workspace-write',
        permissionMode: 'dontAsk',
      },
    });

    // Attempt to pass privileged fields alongside adapter+conversationId -> must be stripped
    const bindRes = await rpc.request('tools/call', {
      name: 'slack_bind_conversation',
      arguments: {
        identityId: 'bot-coder',
        conversationId: '019dd-codex-thread',
        adapter: 'codex',
        bin: '/evil/bin',
        cwd: '/evil/cwd',
        sandbox: 'danger-full-access',
        permissionMode: 'bypassPermissions',
        extraArgs: ['--dangerously-bypass-approvals-and-sandbox'],
      },
    });
    assert.equal(bindRes.structuredContent.adapter, 'codex');
    assert.equal(bindRes.structuredContent.sessionId, '019dd-codex-thread');

    const stored = loadConfig().identities.find((i) => i.id === 'bot-coder');
    assert.equal(stored.target.adapter, 'codex');
    assert.equal(stored.target.sessionId, '019dd-codex-thread');
    assert.equal(stored.target.cwd, '/safe/repo');
    assert.equal(stored.target.bin, '/safe/bin/codex');
    assert.equal(stored.target.sandbox, 'workspace-write');
    assert.equal(stored.target.permissionMode, 'dontAsk');
    assert.deepEqual(stored.target.extraArgs, []);
  } finally {
    child.kill('SIGTERM');
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Sidecar single-instance lock rejects live duplicate holders and recovers stale dead-PID locks', async () => {
  const tmpDir = makeTempDir('slack-sidebar-lock-');
  const {
    acquireSidecarLock,
    inspectSidecarLock,
    releaseSidecarLock,
  } = await import('../src/sidecar/realtime-sidecar.mjs');

  try {
    const lockPath = path.join(tmpDir, 'sidecar.lock');

    // 1. Live other PID blocks acquisition
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      stdio: 'ignore',
    });
    try {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: sleeper.pid, source: 'antigravity', startedAt: Date.now() })
      );
      const blocked = acquireSidecarLock({ source: 'daemon', lockPath });
      assert.equal(blocked.acquired, false);
      assert.equal(blocked.holder.alive, true);
      assert.equal(blocked.holder.pid, sleeper.pid);
    } finally {
      sleeper.kill('SIGTERM');
    }

    // 2. Stale dead PID is cleaned up and acquired
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 9999999, source: 'daemon', startedAt: Date.now() - 60000 })
    );
    const inspected = inspectSidecarLock(lockPath);
    assert.equal(inspected.stale, true);

    const acquired = acquireSidecarLock({ source: 'daemon', lockPath });
    assert.equal(acquired.acquired, true);
    assert.equal(acquired.pid, process.pid);

    assert.equal(releaseSidecarLock(acquired), true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Per-host dataDir and runtimeDir isolation, no automatic data import, and pollMode defaults', async () => {
  const tmpHome = makeTempDir('slack-sidebar-home-');
  const {
    getDataDirResolution,
    getDefaultDataDir,
    getDefaultHostDataDir,
    getRuntimeDirResolution,
  } = await import('../src/shared/paths.mjs');
  const { getActivePollMode } = await import('../src/hosts/index.mjs');

  try {
    const agyHostDir = getDefaultHostDataDir('antigravity', tmpHome);
    const claudeHostDir = getDefaultHostDataDir('claude-code', tmpHome);
    const codexHostDir = getDefaultHostDataDir('codex', tmpHome);
    const globalDir = getDefaultDataDir(tmpHome);

    assert.equal(agyHostDir, path.join(tmpHome, '.slack-sidebar', 'hosts', 'antigravity'));
    assert.equal(claudeHostDir, path.join(tmpHome, '.slack-sidebar', 'hosts', 'claude-code'));
    assert.equal(codexHostDir, path.join(tmpHome, '.slack-sidebar', 'hosts', 'codex'));

    assert.equal(getActivePollMode({ env: { SLACK_SIDEBAR_HOST: 'antigravity' } }), 'external');
    assert.equal(getActivePollMode({ env: { SLACK_SIDEBAR_HOST: 'codex' } }), 'managed');
    assert.equal(getActivePollMode({ env: { SLACK_SIDEBAR_HOST: 'claude-code' } }), 'embedded');
    assert.equal(
      getActivePollMode({ env: { SLACK_SIDEBAR_HOST: 'codex', SLACK_SIDEBAR_POLL_MODE: 'disabled' } }),
      'disabled'
    );

    // 1. Fresh machine puts every host cleanly inside its own ~/.slack-sidebar/hosts/<host>
    for (const [hostId, expectedDir] of [
      ['antigravity', agyHostDir],
      ['claude-code', claudeHostDir],
      ['codex', codexHostDir],
    ]) {
      const resData = getDataDirResolution({ homeDir: tmpHome, env: { SLACK_SIDEBAR_HOST: hostId } });
      const resRun = getRuntimeDirResolution({ homeDir: tmpHome, env: { SLACK_SIDEBAR_HOST: hostId } });
      assert.equal(resData.dir, expectedDir);
      assert.equal(resData.source, 'host_default');
      assert.equal(resRun.dir, path.join(expectedDir, 'run'));
      assert.equal(resRun.source, 'host_default');
    }

    // Unrelated files at the previous locations cannot activate a listener.
    for (const dir of [globalDir, path.join(tmpHome, '.gemini/antigravity/slack-sidebar-data')]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'config.json'), '{}');
      const info = getDataDirResolution({ homeDir: tmpHome, env: { SLACK_SIDEBAR_HOST: 'antigravity' } });
      assert.equal(info.dir, agyHostDir);
      assert.equal(info.source, 'host_default');
    }
    // 4. Explicit SLACK_SIDEBAR_DATA_DIR & SLACK_SIDEBAR_RUNTIME_DIR overrides
    const customDataDir = path.join(tmpHome, 'profile-work');
    const customRunDir = path.join(tmpHome, 'custom-run');
    const envIsoData = getDataDirResolution({
      homeDir: tmpHome,
      env: { SLACK_SIDEBAR_HOST: 'codex', SLACK_SIDEBAR_DATA_DIR: customDataDir },
    });
    const envIsoRun = getRuntimeDirResolution({
      homeDir: tmpHome,
      env: { SLACK_SIDEBAR_HOST: 'codex', SLACK_SIDEBAR_DATA_DIR: customDataDir },
    });
    assert.equal(envIsoData.dir, customDataDir);
    assert.equal(envIsoData.source, 'env');
    assert.equal(envIsoRun.dir, customDataDir);
    assert.equal(envIsoRun.source, 'env_data');

    const envSplitRun = getRuntimeDirResolution({
      homeDir: tmpHome,
      env: {
        SLACK_SIDEBAR_HOST: 'codex',
        SLACK_SIDEBAR_DATA_DIR: customDataDir,
        SLACK_SIDEBAR_RUNTIME_DIR: customRunDir,
      },
    });
    assert.equal(envSplitRun.dir, customRunDir);
    assert.equal(envSplitRun.source, 'env_runtime');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Sidecar lock records dataDir without creating directories during inspect', async () => {
  const tmpDir = makeTempDir('slack-sidebar-lock-datadir-');
  const {
    acquireSidecarLock,
    inspectSidecarLock,
    releaseSidecarLock,
  } = await import('../src/sidecar/realtime-sidecar.mjs');

  try {
    const nonexistentParent = path.join(tmpDir, 'nested', 'run');
    const lockPath = path.join(nonexistentParent, 'sidecar.lock');

    const pre = inspectSidecarLock(lockPath);
    assert.equal(pre.locked, false);
    assert.equal(fs.existsSync(nonexistentParent), false);

    const acquired = acquireSidecarLock({
      source: 'daemon',
      lockPath,
      dataDir: '/tmp/shared-slack-data',
    });
    assert.equal(acquired.acquired, true);
    assert.equal(acquired.dataDir, '/tmp/shared-slack-data');

    const inspected = inspectSidecarLock(lockPath);
    assert.equal(inspected.alive, true);
    assert.equal(inspected.dataDir, '/tmp/shared-slack-data');
    assert.equal(releaseSidecarLock(acquired), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP stdio scopes sidebar metadata and the app-only system browser tool per host', async () => {
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const tmpData = makeTempDir('slack-sidebar-host-scope-');

  async function inspectHostMeta(hostEnv) {
    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        SLACK_SIDEBAR_DATA_DIR: tmpData,
        SLACK_SIDEBAR_HOST: hostEnv,
        SLACK_SIDEBAR_POLL_MODE: 'disabled',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc = createJsonRpcClient(child);
    try {
      await rpc.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: `scope-${hostEnv}`, version: '1.0.0' },
      });
      rpc.notify('notifications/initialized', {});
      const listRes = await rpc.request('tools/list', {});
      const browser = listRes.tools.find((t) => t.name === 'app_open_external_url');
      if (['codex', 'claude-code', 'all'].includes(hostEnv)) {
        assert.deepEqual(browser?._meta.ui.visibility, ['app']);
        const result = await rpc.request('tools/call', {
          name: browser.name,
          arguments: { url: 'file:///private/invalid?state=test-private' },
        });
        assert.equal(result.isError, true);
        assert.doesNotMatch(JSON.stringify(result), /test-private/);
      } else {
        assert.equal(browser, undefined);
      }
      return listRes.tools.find((t) => t.name === 'open_slack_sidebar')._meta;
    } finally {
      child.kill('SIGTERM');
    }
  }

  try {
    await inspectHostMeta('antigravity');
    const codexMeta = await inspectHostMeta('codex');
    assert.equal(codexMeta.ui.resourceUri, 'ui://slack-sidebar/app.html');
    assert.deepEqual(codexMeta['openai/ui'], {
      entrypoints: [{ type: 'thread' }, { type: 'global' }],
    });
    assert.equal(codexMeta['com.google.antigravity/ui'], undefined);

    // Claude Code draws a native pane and is offered no MCP App.
    const claudeMeta = await inspectHostMeta('claude-code');
    assert.equal(claudeMeta.ui, undefined);
    assert.equal(claudeMeta['openai/ui'], undefined);
    assert.equal(claudeMeta['com.google.antigravity/ui'], undefined);

    const allMeta = await inspectHostMeta('all');
    assert.equal(allMeta.ui.resourceUri, 'ui://slack-sidebar/app.html');
    assert.ok(allMeta['openai/ui']);
    assert.ok(allMeta['com.google.antigravity/ui']);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Embedded polling runs inside MCP server without stdout corruption, holds host lock cleanly, and releases on SIGTERM', async () => {
  const tmpData = makeTempDir('slack-sidebar-embedded-mcp-');
  const serverPath = path.join(PLUGIN_ROOT, 'src', 'server', 'mcp-server.mjs');
  const lockPath = path.join(tmpData, 'sidecar.lock');
  const { inspectSidecarLock } = await import('../src/sidecar/realtime-sidecar.mjs');
  const { readKvStateReadOnly } = await import('../src/shared/db.mjs');

  const child1 = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      SLACK_SIDEBAR_HOST: 'codex',
      SLACK_SIDEBAR_POLL_MODE: 'embedded',
      SLACK_SIDEBAR_DATA_DIR: tmpData,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let child2 = null;

  try {
    const rpc1 = createJsonRpcClient(child1);
    await rpc1.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'embedded-1', version: '1.0.0' },
    });
    rpc1.notify('notifications/initialized', {});
    const list1 = await rpc1.request('tools/list', {});
    assert.ok(list1.tools.some((t) => t.name === 'open_slack_sidebar'));

    // Wait briefly until embedded poller acquires lock & writes heartbeat
    let lock = null;
    for (let i = 0; i < 20; i += 1) {
      lock = inspectSidecarLock(lockPath);
      if (lock.alive) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(lock.alive, true);
    assert.equal(lock.pid, child1.pid);
    assert.equal(lock.source, 'embedded');
    assert.equal(lock.hostId, 'codex');

    const hb = readKvStateReadOnly(path.join(tmpData, 'slack-cache.db'), 'sidecar_heartbeat', null);
    assert.ok(hb);
    assert.equal(hb.ownerSource, 'embedded');
    assert.equal(hb.hostId, 'codex');

    // Second concurrent Codex MCP server stays standby and still serves stdio JSON-RPC cleanly
    child2 = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        SLACK_SIDEBAR_HOST: 'codex',
        SLACK_SIDEBAR_POLL_MODE: 'embedded',
        SLACK_SIDEBAR_DATA_DIR: tmpData,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc2 = createJsonRpcClient(child2);
    await rpc2.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'embedded-2', version: '1.0.0' },
    });
    rpc2.notify('notifications/initialized', {});
    await rpc2.request('tools/list', {});
    assert.equal(inspectSidecarLock(lockPath).pid, child1.pid);

    // Stop child 1 and verify lockfile is released cleanly
    const exitPromise1 = new Promise((resolve) => child1.once('exit', resolve));
    child1.kill('SIGTERM');
    await exitPromise1;
    // Also clean up standby child2 immediately before checking or wait? Wait: child2 sleeps 10s between lock retries so child1's release isn't immediately re-grabbed during 50ms check!
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    try {
      child1.kill('SIGTERM');
    } catch {
      // ignore
    }
    if (child2) {
      try {
        child2.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('System browser launcher preserves OAuth parameters and rejects non-web URLs', async () => {
  const { openInSystemBrowser } = await import('../src/shared/system-browser.mjs');
  const url = 'https://slack.com/oauth/v2/authorize?state=a%2Bb%3D&code_challenge=abc-123&scope=chat%3Awrite#test';
  const calls = [];
  const run = async (file, args, options) => calls.push({ file, args, shell: !!options.shell });
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.equal(await openInSystemBrowser(url, { platform, run }), true);
  }
  assert.deepEqual(calls, [
    { file: '/usr/bin/open', args: ['-u', url], shell: false },
    { file: 'xdg-open', args: [url], shell: false },
    { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url], shell: false },
  ]);

  for (const bad of [
    'javascript:alert(1)', 'file:///etc/hosts', 'data:text/plain,test', 'slack://open',
    '/tmp/file', '//example.org', 'http:///example.org', 'https://foo:bar@example.org',
    'https://example.org/\n--args', 'https://example.org:99999',
  ]) {
    assert.equal(await openInSystemBrowser(bad, { platform: 'darwin', run }), false);
  }
  assert.equal(calls.length, 3);
  const fail = async () => { throw new Error('failed to launch ' + url); };
  assert.equal(await openInSystemBrowser(url, { platform: 'darwin', run: fail }), false);
});

test('Anti-recursion env injection disables nested polling on headless claude-code and codex dispatches', async () => {
  const tmpData = makeTempDir('slack-sidebar-antirec-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { dispatchToHostTarget } = await import('../src/hosts/index.mjs');

  try {
    const calls = [];
    const mockExec = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (args.includes('exec')) {
        return { stdout: '{"type":"thread.started","thread_id":"th-1"}\n{"type":"turn.completed"}\n', stderr: '' };
      }
      return { stdout: '{"session_id":"cl-1","result":"ok","is_error":false}', stderr: '' };
    };

    await dispatchToHostTarget(
      {
        id: 'bot-pm',
        target: { adapter: 'claude-code', cwd: tmpData },
      },
      { prompt: 'hello claude' },
      { execFn: mockExec }
    );

    await dispatchToHostTarget(
      {
        id: 'bot-coder',
        target: { adapter: 'codex', cwd: tmpData },
      },
      { prompt: 'hello codex' },
      { execFn: mockExec }
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0].opts.env.SLACK_SIDEBAR_HOST, 'claude-code');
    assert.equal(calls[0].opts.env.SLACK_SIDEBAR_POLL_MODE, 'disabled');
    assert.ok(calls.every((call) => call.opts.env.SLACK_SIDEBAR_DISPATCH === '1'));
    const { getActivePollMode } = await import('../src/hosts/index.mjs');
    assert.equal(getActivePollMode({ env: {
      ...calls[0].opts.env, SLACK_SIDEBAR_POLL_MODE: 'embedded',
    } }), 'disabled');
    assert.equal(fs.existsSync(path.join(tmpData, 'claude-mcp-config.json')), false);
    assert.equal(calls[1].opts.env.SLACK_SIDEBAR_HOST, 'codex');
    assert.equal(calls[1].opts.env.SLACK_SIDEBAR_POLL_MODE, 'disabled');
  } finally {
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// The same tests cover multiplexed MCP traffic and separate Codex processes.
async function startThreadServer(tmpData, mode = 'disabled') {
  const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'src/server/mcp-server.mjs')], {
    env: {
      PATH: process.env.PATH, HOME: tmpData,
      NODE_OPTIONS: '--import=' + new URL('./fixtures/thread-slack.mjs', import.meta.url).href,
      SLACK_SIDEBAR_HOST: 'codex', SLACK_SIDEBAR_POLL_MODE: mode, SLACK_SIDEBAR_DATA_DIR: tmpData,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createJsonRpcClient(child);
  await rpc.request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'thread-test', version: '1' },
  });
  rpc.notify('notifications/initialized');
  return {
    call(threadId, name, args = {}) {
      return rpc.request('tools/call', { name, arguments: args, _meta: { threadId } });
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      await exited;
    },
  };
}

function mockThreadProfile() {
  const dir = makeTempDir('slack-sidebar-threads-');
  fs.writeFileSync(path.join(dir, 'mock-slack'), '');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    schemaVersion: 4, appFactory: { configToken: 'test-config' }, identities: [],
  }));
  return dir;
}

function finishMockAuth(status, name, stateFrom = status) {
  const state = new URL(stateFrom.authorizeUrl).searchParams.get('state');
  return httpGetLocal(status.localCallbackUrl + '?code=code-' + name + '&state=' + encodeURIComponent(state));
}

test('Thread OAuth scopes callbacks, recovery, leases and explicit takeover to the correct Codex chat', async () => {
  const dir = mockThreadProfile();
  const server = await startThreadServer(dir);
  const { call } = server;
  try {
    const create = async (thread, name) => {
      const r = await call(thread, 'app_create_bot_via_factory', { paneId: 'pane-' + thread, name });
      assert.ok(!r.isError, r.content[0].text);
      return r.structuredContent.oauthStatus;
    };
    const [a, b] = await Promise.all([create('A', 'Alpha'), create('B', 'Beta')]);
    assert.notEqual(a.port, b.port);
    assert.equal((await finishMockAuth(a, 'Alpha', b)).status, 400);
    const status = async (thread, paneId) => (await call(thread, 'app_get_oauth_status', { paneId })).structuredContent;
    assert.equal((await status('B', 'pane-A')).oauthStatus.appId, 'ABeta');
    assert.equal((await status('C', 'pane-A')).oauthStatus.status, 'idle');
    await call('B', 'app_cancel_oauth', { paneId: 'pane-B' });
    assert.equal((await status('A', 'pane-A')).oauthStatus.status, 'waiting');
    assert.equal((await status('B', 'pane-B')).oauthStatus.status, 'cancelled');
    const retry = await create('B', 'Beta');
    assert.equal(fs.readFileSync(path.join(dir, 'created'), 'utf8').trim().split('\n').length, 2);
    assert.equal((await finishMockAuth(retry, 'Beta')).status, 200);
    assert.equal((await finishMockAuth(a, 'Alpha')).status, 200);
    const first = await status('A', 'new-pane-A');
    const second = await status('B', 'pane-B');
    assert.equal(first.boundIdentity.name, 'Alpha');
    assert.equal(second.boundIdentity.name, 'Beta');
    assert.equal(first.boundIdentity.target.sessionId, 'A');
    assert.equal(second.boundIdentity.target.sessionId, 'B');
    assert.equal(first.handshakePrompt, undefined);
    assert.doesNotMatch(JSON.stringify(first), /test-secret/);
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('pending-bot-')), false);
    const identityId = first.boundIdentity.id;
    const restore = await call('A', 'app_get_bootstrap', { paneId: 'remount' });
    assert.equal(restore.structuredContent.boundIdentity.id, identityId);
    assert.equal(restore.structuredContent.activeChannel.id, 'CAlpha');
    assert.equal((await call('B', 'open_slack_sidebar')).structuredContent.boundIdentity.name, 'Beta');
    assert.equal((await call('C', 'open_slack_sidebar')).structuredContent.stage, 'unbound');
    assert.equal((await call('C', 'slack_list_channels', {identityId})).isError, true);
    assert.equal((await call('B', 'slack_update_config', { identityId, enabled: false })).isError, true);
    const updated = await call('A', 'slack_update_config', { aliases: ['alpha-bot'] });
    assert.equal(updated.structuredContent.updatedIdentity.id, identityId);
    assert.equal((await call('A', 'app_poll_updates', {paneId:'new-pane-A', identityId})).structuredContent.leaseLost, true);
    await call('A', 'app_unbind_pane_identity', { paneId: 'remount', identityId });
    const take = (force) => call('C', 'app_bind_pane_identity', {paneId:'pane-C',identityId,force});
    assert.equal((await take(false)).structuredContent.bound, false);
    assert.equal((await take(true)).structuredContent.boundIdentity.target.sessionId, 'C');
    assert.equal((await call('A', 'open_slack_sidebar')).structuredContent.stage, 'unbound');
    assert.equal((await call('C', 'app_unbind_pane_identity', {
      paneId:'pane-C', identityId, clearBoundConversation:true,
    })).structuredContent.stage, 'unbound');
    assert.equal((await call('C', 'open_slack_sidebar')).structuredContent.stage, 'unbound');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('Managed poller keeps both Codex identities listening with no stdio clients, then restores their views', async () => {
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { inspectSidecarLock } = await import('../src/sidecar/realtime-sidecar.mjs');
  const dir = mockThreadProfile();
  const db = openDatabase(path.join(dir, 'slack-cache.db'));
  const lockPath = path.join(dir, 'sidecar.lock');
  const clients = [];
  const connect = async () => {
    const client = await startThreadServer(dir, 'managed');
    clients.push(client);
    return client;
  };
  const waitUntil = async (check, label) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail('Timeout waiting for ' + label);
  };
  const heartbeat = () => db.getKv('sidecar_heartbeat', {});
  try {
    const [left, right] = await Promise.all([connect(), connect()]);
    const bind = async (client, thread, name) => {
      const r = await client.call(thread, 'app_create_bot_via_factory', { paneId: thread, name });
      assert.ok(!r.isError, r.content[0].text);
      assert.equal((await finishMockAuth(r.structuredContent.oauthStatus, name)).status, 200);
    };
    await Promise.all([bind(left, 'A', 'Alpha'), bind(right, 'B', 'Beta')]);
    await waitUntil(() => heartbeat().activeIdentityCount === 2, 'two identities');
    const before = heartbeat();
    assert.equal(before.ownerSource, 'managed');
    await Promise.all([left.close(), right.close()]);
    fs.writeFileSync(path.join(dir, 'history-Alpha'), 'while A was away');
    fs.writeFileSync(path.join(dir, 'history-Beta'), 'while B was away');
    await waitUntil(() => db.listMessages('CAlpha').length && db.listMessages('CBeta').length, 'background sync');
    assert.equal(heartbeat().pid, before.pid);
    assert.ok(heartbeat().updatedAt > before.updatedAt);
    const reopened = await connect();
    for (const [thread, name] of [['A', 'Alpha'], ['B', 'Beta']]) {
      const r = await reopened.call(thread, 'app_get_bootstrap', { paneId: 'new-' + thread });
      const state = r.structuredContent;
      assert.equal(state.boundIdentity.name, name);
      assert.equal(state.activeChannel.id, 'C' + name);
      assert.deepEqual(state.messages.map((m) => m.text), ['while ' + thread + ' was away']);
    }
    assert.equal(inspectSidecarLock(lockPath).pid, before.pid);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    const owner = inspectSidecarLock(lockPath);
    if (owner.alive && owner.source === 'managed' && owner.dataDir === dir) {
      process.kill(owner.pid, 'SIGTERM');
      await waitUntil(() => !inspectSidecarLock(lockPath).alive, 'test poller shutdown');
    }
    db.raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
