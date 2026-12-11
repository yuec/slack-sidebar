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
    assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'src', 'shared', 'oauth.mjs')), true);

    const appResource = await rpc.request('resources/read', { uri: 'ui://slack-sidebar/app.html' });
    assert.equal(appResource.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(appResource.contents[0].text.includes('Slack Sidebar'));

    const openRes = await rpc.request('tools/call', { name: 'open_slack_sidebar', arguments: {} });
    assert.ok(!openRes.isError);
    assert.equal(openRes.structuredContent.stage, 'unbound');

    process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
    const { saveConfig, upsertIdentityConfig } = await import('../src/shared/config.mjs');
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
        { id: 'C_ENG_INCIDENTS', name: 'eng-incidents', kind: 'public_channel', last_ts: '100.001' },
        { id: 'C_SUPPLY_CHAIN', name: 'supply-chain-ops', kind: 'public_channel', last_ts: '100.000' },
      ]);
      seedDb.reconcileIdentityChannels('bot-smoke', [
        'C_DM_ALEX',
        'C_ENG_INCIDENTS',
        'C_SUPPLY_CHAIN',
      ]);
      seedDb.upsertMessages(
        [
          { channel_id: 'C_DM_ALEX', ts: '100.001', user_id: 'U_ALEX', user_name: 'Alex Chen', text: 'First msg', source: 'poll' },
          { channel_id: 'C_DM_ALEX', ts: '100.002', user_id: 'U_ALEX', user_name: 'Alex Chen', text: 'Second msg', source: 'poll' },
        ],
        { incrementUnreadForInactive: false }
      );
    } finally {
      seedDb.close();
    }

    const bindSmokeRes = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-mcp-smoke', identityId: 'bot-smoke' },
    });
    assert.equal(bindSmokeRes.structuredContent.stage, 'active');
    assert.ok(bindSmokeRes.structuredContent.channels.length >= 3);

    const chList = await rpc.request('tools/call', { name: 'slack_list_channels', arguments: {} });
    assert.ok(chList.structuredContent.channels.some((c) => c.id === 'C_DM_ALEX'));

    const selectRes = await rpc.request('tools/call', {
      name: 'app_select_view',
      arguments: { paneId: 'pane-mcp-smoke', identityId: 'bot-smoke', channelId: 'C_DM_ALEX', threadTs: null },
    });
    assert.equal(selectRes.structuredContent.activeChannel.id, 'C_DM_ALEX');

    const activeCtx = await rpc.request('tools/call', {
      name: 'slack_get_active_context',
      arguments: { limit: 10 },
    });
    assert.equal(activeCtx.structuredContent.channel.id, 'C_DM_ALEX');
    assert.ok(activeCtx.structuredContent.messages.length >= 2);

    const activeRes = await rpc.request('resources/read', { uri: 'slack://active' });
    assert.ok(activeRes.contents[0].text.includes('C_DM_ALEX'));

    // Save secret tokens via config store (mode 0600) and verify zero token leakage in model-visible tools
    const secretToken = 'xoxp-secret-smoke-1234567890-abcdef';
    const secretRefresh = 'xoxe-mock-refresh-smoke-abcdef123456';
    saveConfig({
      userToken: secretToken,
      refreshToken: secretRefresh,
      tokenExpiresAt: Date.now() + 43200 * 1000,
    });
    await rpc.request('tools/call', {
      name: 'app_save_identity_settings',
      arguments: {
        identityId: 'user-default',
        wakeup: { enabled: true, triggerKeywords: ['urgent'] },
      },
    });

    const cfgStat = fs.statSync(path.join(tmpData, 'config.json'));
    assert.equal(cfgStat.mode & 0o777, 0o600, 'config.json must be chmod 0600');

    const statusRes = await rpc.request('tools/call', { name: 'slack_sidecar_status', arguments: {} });
    const statusJson = JSON.stringify(statusRes);
    assert.ok(!statusJson.includes(secretToken), 'raw userToken must NEVER appear in model-visible tool output');
    assert.ok(!statusJson.includes(secretRefresh), 'raw refreshToken must NEVER appear in model-visible tool output');
    assert.equal(statusRes.structuredContent.config.hasUserToken, true);
    assert.equal(statusRes.structuredContent.config.hasRefreshToken, true);

    // Inspect config & capabilities via slack_get_config + slack://config
    const getCfgRes = await rpc.request('tools/call', { name: 'slack_get_config', arguments: {} });
    assert.ok(!JSON.stringify(getCfgRes).includes(secretToken));
    assert.ok(!JSON.stringify(getCfgRes).includes(secretRefresh));
    assert.ok(getCfgRes.structuredContent.schema.length >= 16);
    assert.ok(getCfgRes.structuredContent.capabilities.tools.some((t) => t.name === 'slack_update_config'));

    const cfgResource = await rpc.request('resources/read', { uri: 'slack://config' });
    const cfgResJson = JSON.parse(cfgResource.contents[0].text);
    assert.ok(!cfgResource.contents[0].text.includes(secretToken));
    assert.ok(!cfgResource.contents[0].text.includes(secretRefresh));
    assert.equal(cfgResJson.config.values.hasUserToken, true);
    assert.equal(cfgResJson.config.values.hasRefreshToken, true);

    // Update non-secret config via slack_update_config (must preserve existing secret tokens)
    const updCfgRes = await rpc.request('tools/call', {
      name: 'slack_update_config',
      arguments: {
        identityId: 'user-default',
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
    assert.equal(updCfgRes.structuredContent.config.hasUserToken, true);
    assert.equal(updCfgRes.structuredContent.config.hasRefreshToken, true);
    const storedDiskCfg = JSON.parse(fs.readFileSync(path.join(tmpData, 'config.json'), 'utf8'));
    assert.equal(storedDiskCfg.userToken, secretToken, 'slack_update_config must preserve existing tokens');
    assert.equal(storedDiskCfg.refreshToken, secretRefresh, 'slack_update_config must preserve refreshToken');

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

test('Sidecar wake-up engine evaluates rules, deduplicates, prevents self-loops, and avoids shell injection', async () => {
  const tmpData = makeTempDir('slack-sidebar-wake-');
  const tmpMarker = path.join(tmpData, 'pwned');
  const mockBin = path.join(tmpData, 'mock-agentapi.mjs');
  const callsLog = path.join(tmpData, 'calls.jsonl');

  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log('mock-conv-123');
`,
    { mode: 0o755 }
  );

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  process.env.SLACK_SIDEBAR_AGENTAPI_BIN = mockBin;

  const { openDatabase } = await import('../src/shared/db.mjs');
  const { maybeWakeAgent } = await import('../src/sidecar/realtime-sidecar.mjs');
  const db = openDatabase();

  try {
    db.upsertChannels([{ id: 'C_WATCH', name: 'alerts', kind: 'public_channel', watched: true }]);
    const cfg = {
      wakeup: {
        enabled: true,
        mode: 'new-conversation',
        targetConversationId: '',
        triggerKeywords: ['urgent'],
        watchedChannelsOnly: true,
        cooldownSec: 0,
      },
    };

    // 1. Self message must NOT wake
    const selfRes = await maybeWakeAgent(db, cfg, {
      channel_id: 'C_WATCH',
      ts: '200.001',
      user_id: 'U_SELF',
      user_name: 'Self',
      text: '@alice urgent self',
      source: 'poll',
    }, { selfUserId: 'U_SELF' });
    assert.equal(selfRes.triggered, false);

    // 2. Shell metacharacters must be passed literally via execFile argv, never executed
    const payloadText = `urgent check $(touch ${tmpMarker}) ; rm -rf /`;
    const wake1 = await maybeWakeAgent(db, cfg, {
      channel_id: 'C_WATCH',
      ts: '200.002',
      user_id: 'U_ALICE',
      user_name: 'Alice',
      text: payloadText,
      source: 'poll',
    }, { selfUserId: 'U_SELF' });
    assert.equal(wake1.triggered, true);
    assert.equal(fs.existsSync(tmpMarker), false, 'Shell injection marker must NOT exist');

    // 3. Duplicate (channel_id, ts) must be deduplicated
    const wakeDup = await maybeWakeAgent(db, cfg, {
      channel_id: 'C_WATCH',
      ts: '200.002',
      user_id: 'U_ALICE',
      user_name: 'Alice',
      text: payloadText,
      source: 'poll',
    }, { selfUserId: 'U_SELF' });
    assert.equal(wakeDup.triggered, false);
    assert.equal(wakeDup.reason, 'already_processed');

    const recordedCalls = fs
      .readFileSync(callsLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(recordedCalls.length, 1);
    assert.equal(recordedCalls[0][0], 'new-conversation');
    assert.ok(recordedCalls[0][1].includes(payloadText));
  } finally {
    db.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    delete process.env.SLACK_SIDEBAR_AGENTAPI_BIN;
  }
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
  process.env.SLACK_WAKEUP_ENABLED = 'true';
  process.env.SLACK_WAKEUP_KEYWORDS = 'sev1, 紧急告警';

  try {
    const { loadConfig } = await import('../src/shared/config.mjs');
    const cfg = loadConfig();
    assert.equal(cfg.pollIntervalSec, 15);
    assert.equal(cfg.wakeup.enabled, true);
    assert.deepEqual(cfg.wakeup.triggerKeywords, ['sev1', '紧急告警']);
    assert.equal(fs.existsSync(path.join(tmpData, 'config.json')), false);
  } finally {
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    delete process.env.SLACK_POLL_INTERVAL_SEC;
    delete process.env.SLACK_WAKEUP_ENABLED;
    delete process.env.SLACK_WAKEUP_KEYWORDS;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('evaluateWakeupMatch supports @self raw user ID and renamed @alice handle while ignoring self-authored messages', async () => {
  const { evaluateWakeupMatch } = await import('../src/shared/wakeup-matcher.mjs');
  const cfg = {
    wakeup: {
      enabled: true,
      mode: 'active-pane',
      triggerOnSelfMention: true,
      triggerOnDirectMessage: false,
      triggerOnAllMessages: false,
      triggerKeywords: [],
      watchedChannelsOnly: false,
      activeChannelOnly: true,
      cooldownSec: 5,
    },
  };
  const selfIdentity = { userId: 'U01SELFUSER', name: 'alice', displayName: 'alice', realName: 'alice' };

  // 1. Matches raw <@U01SELFUSER> in raw_json even when display text differs
  const m1 = evaluateWakeupMatch(
    cfg,
    {
      channel_id: 'C01DEVCHAN',
      ts: '300.001',
      user_id: 'U01OTHERUSR',
      user_name: 'Andy',
      text: '@oldname 请看下PR',
      raw_json: JSON.stringify({ text: '<@U01SELFUSER> 请看下PR' }),
      source: 'poll',
    },
    { selfIdentity }
  );
  assert.equal(m1.matched, true);
  assert.equal(m1.rule, 'self_mention:<@U01SELFUSER>');

  // 2. Matches renamed @alice handle in text (including thread reply)
  const m2 = evaluateWakeupMatch(
    cfg,
    {
      channel_id: 'C01DEVCHAN',
      ts: '300.002',
      thread_ts: '300.000',
      user_id: 'U01OTHERUSR',
      user_name: 'Andy',
      text: '你好 @alice，线程里同步一下进展',
      source: 'thread_poll',
    },
    { selfIdentity }
  );
  assert.equal(m2.matched, true);
  assert.equal(m2.rule, 'self_mention:@alice');

  // 3. Does not match email-like foo@alice.com or self-authored messages
  const mEmail = evaluateWakeupMatch(
    cfg,
    {
      channel_id: 'C01DEVCHAN',
      ts: '300.003',
      user_id: 'U01OTHERUSR',
      text: 'contact test@alice.com',
      source: 'poll',
    },
    { selfIdentity }
  );
  assert.equal(mEmail.matched, false);

  const mSelf = evaluateWakeupMatch(
    cfg,
    {
      channel_id: 'C01DEVCHAN',
      ts: '300.004',
      user_id: 'U01SELFUSER',
      text: '@alice test',
      source: 'poll',
    },
    { selfIdentity }
  );
  assert.equal(mSelf.matched, false);
  assert.equal(mSelf.reason, 'user_self_message');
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

test('Sidecar send-message mode passes --as-user and enforces activeChannelOnly', async () => {
  const tmpData = makeTempDir('slack-sidebar-sendmsg-');
  const mockBin = path.join(tmpData, 'mock-agentapi.mjs');
  const callsLog = path.join(tmpData, 'calls.jsonl');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log('ok');
`,
    { mode: 0o755 }
  );

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  process.env.SLACK_SIDEBAR_AGENTAPI_BIN = mockBin;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { maybeWakeAgent } = await import('../src/sidecar/realtime-sidecar.mjs');
  const db = openDatabase();

  try {
    db.upsertChannels([
      { id: 'C_ACTIVE', name: 'dev-channel', kind: 'public_channel' },
      { id: 'C_OTHER', name: 'other', kind: 'public_channel' },
    ]);
    db.touchPaneSession('pane-1', 'C_ACTIVE', null);
    const cfg = {
      wakeup: {
        enabled: true,
        mode: 'send-message',
        targetConversationId: 'conv-xyz',
        triggerOnSelfMention: true,
        triggerKeywords: [],
        watchedChannelsOnly: false,
        activeChannelOnly: true,
        cooldownSec: 0,
      },
    };
    const selfIdentity = { userId: 'U01SELFUSER', name: 'alice', displayName: 'alice' };

    const skipped = await maybeWakeAgent(
      db,
      cfg,
      { channel_id: 'C_OTHER', ts: '400.001', user_id: 'U_BOB', text: '@alice hi', source: 'poll' },
      { selfIdentity }
    );
    assert.equal(skipped.triggered, false);
    assert.equal(skipped.reason, 'not_active_channel');

    const sent = await maybeWakeAgent(
      db,
      cfg,
      { channel_id: 'C_ACTIVE', ts: '400.002', user_id: 'U_BOB', text: '@alice please review', source: 'poll' },
      { selfIdentity }
    );
    assert.equal(sent.triggered, true);
    const calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 3), ['send-message', '--as-user', 'conv-xyz']);
  } finally {
    db.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    delete process.env.SLACK_SIDEBAR_AGENTAPI_BIN;
  }
});

test('Username rename propagates to cached message authors, thread @mentions, DM channels, and syncSeq', async () => {
  const tmpData = makeTempDir('slack-sidebar-rename-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { syncWorkspaceUsers } = await import('../src/shared/slack-api.mjs');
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
    db.setKv('self_identity', { userId: 'U_RENAME', name: 'oldhandle', displayName: 'OldName', realName: 'OldName' });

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
    const res = await syncWorkspaceUsers(db, { userToken: 'xoxp-mock-rename' });

    assert.equal(res.changed.length, 1);
    assert.ok(db.getSyncSeq() > seqBefore, 'syncSeq must bump on rename propagation');

    const topMsgs = db.listMessages('C_DEV');
    assert.equal(topMsgs[0].user_name, 'NewName');

    const threadMsgs = db.listThreadMessages('C_DEV', '500.001');
    assert.equal(threadMsgs[1].text, '@NewName check this thread');

    const dm = db.getChannel('D_RENAME');
    assert.equal(dm.name, 'DM: NewName');

    const selfId = db.getKv('self_identity');
    assert.equal(selfId.displayName, 'NewName');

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
    assert.equal('autoAck' in getCfgRes.structuredContent.values.wakeup, false);
    assert.equal('autoAckText' in getCfgRes.structuredContent.values.wakeup, false);
    assert.equal('replyLifecycle' in getCfgRes.structuredContent.values.wakeup, false);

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
      db1.upsertMessages([m1], { incrementUnreadForInactive: false });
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
      db2.upsertMessages([r1], { incrementUnreadForInactive: false });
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

test('Sidecar maybeWakeAgent dispatches neutral factual Slack event without posting to Slack', async () => {
  const tmpData = makeTempDir('slack-sidebar-sidecar-neutral-');
  const mockBin = path.join(tmpData, 'mock-agentapi.mjs');
  const callsLog = path.join(tmpData, 'calls.jsonl');
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log('ok');
`,
    { mode: 0o755 }
  );

  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  process.env.SLACK_SIDEBAR_AGENTAPI_BIN = mockBin;
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { maybeWakeAgent } = await import('../src/sidecar/realtime-sidecar.mjs');
  const db = openDatabase();

  try {
    db.upsertChannels([{ id: 'C_THREAD', name: 'dev-channel', kind: 'public_channel' }]);
    db.touchPaneSession('pane-1', 'C_THREAD', null);
    const selfIdentity = { userId: 'U01SELFUSER', name: 'alice', displayName: 'alice' };

    const cfg = {
      sendAs: 'auto',
      wakeup: {
        enabled: true,
        mode: 'send-message',
        targetConversationId: 'conv-neutral',
        triggerOnSelfMention: true,
        triggerKeywords: [],
        watchedChannelsOnly: false,
        activeChannelOnly: true,
        cooldownSec: 0,
      },
    };

    const res = await maybeWakeAgent(
      db,
      cfg,
      {
        channel_id: 'C_THREAD',
        ts: '600.005',
        thread_ts: '600.001',
        user_id: 'U_BOB',
        user_name: 'Bob',
        text: '@alice 请处理线程任务',
        source: 'thread_poll',
      },
      { selfIdentity }
    );
    assert.equal(res.triggered, true);
    assert.equal(res.ack, undefined);

    const calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
    assert.ok(calls[0][3].includes('[Slack] #dev-channel (线程回复) | Bob'));
    assert.ok(calls[0][3].includes('ref: channel=C_THREAD thread=600.001 ts=600.005'));
    assert.equal(calls[0][3].includes('右侧 Slack 侧边栏'), false);
    assert.equal(calls[0][3].includes('开始处理'), false);
    assert.equal(calls[0][3].includes('处理完成'), false);
    assert.equal(calls[0][3].includes('请勿重复回复'), false);

    const msgCount = db.raw.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt;
    assert.equal(msgCount, 0, 'Sidecar wakeup must not insert outgoing Slack messages');
  } finally {
    db.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    delete process.env.SLACK_SIDEBAR_AGENTAPI_BIN;
  }
});

test('v3.0.0 exposes pluginVersion across polls, multi-identity onboarding UI markers, and persists empty keywords / 0 cooldown', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  const expectedVersion = manifest.version;
  assert.equal(expectedVersion, '3.0.0');

  const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'app.html'), 'utf8');
  assert.ok(html.includes('version-banner'));
  assert.ok(html.includes('onboarding-view'));
  assert.ok(html.includes('wait-channel-view'));
  assert.ok(html.includes('identity-pool-card'));
  assert.ok(html.includes('identity-add-card'));
  assert.ok(html.includes('btn-identity-pill'));
  assert.ok(html.includes('btn-mute'));
  assert.ok(html.includes('btn-copy-manifest'));
  assert.ok(html.includes('btn-factory-create-bot'));
  assert.ok(html.includes('factory-duplicate-warning'));
  assert.ok(html.includes('btn-unbind-clear-bg'));
  assert.ok(html.includes('inp-smart-token'));
  assert.ok(html.includes('btn-smart-token-submit'));
  assert.ok(html.includes('btn-toggle-add-identity'));
  assert.ok(html.includes('wait-public-channels'));
  assert.ok(html.includes('btn-wait-view-dms'));
  assert.ok(html.includes('btn-sidebar-browse-public'));
  assert.ok(html.includes('inp-factory-auth-token'));
  assert.ok(html.includes('btn-activate-factory'));
  assert.ok(html.includes('bot-name-error'));
  assert.ok(html.includes('btn-toggle-more-methods'));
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
    assert.equal(getCfg.structuredContent.values.schemaVersion, 3);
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

test('v1.6.0 supports DM & all-messages triggers, ignores watchedChannelsOnly in active-pane, preserves cooldown 0, and clears wakeup logs', async () => {
  const { evaluateWakeupMatch } = await import('../src/shared/wakeup-matcher.mjs');
  const selfIdentity = { userId: 'U_SELF', name: 'alice', displayName: 'alice', realName: 'alice' };

  const dmChannel = { id: 'D_ANDY', name: 'DM: Andy', kind: 'im', watched: false };
  const pubUnwatched = { id: 'C_PUB', name: 'general', kind: 'public_channel', watched: false };

  // 1. DM without @me matches when triggerOnDirectMessage=true, even if watchedChannelsOnly=true in active-pane mode
  const dmOn = evaluateWakeupMatch(
    {
      wakeup: {
        enabled: true,
        mode: 'active-pane',
        triggerOnSelfMention: true,
        triggerOnDirectMessage: true,
        triggerOnAllMessages: false,
        triggerKeywords: [],
        watchedChannelsOnly: true,
        cooldownSec: 0,
      },
    },
    { channel_id: 'D_ANDY', ts: '700.001', user_id: 'U_ANDY', text: '在吗，帮看个问题', source: 'socket' },
    { channel: dmChannel, selfIdentity }
  );
  assert.equal(dmOn.matched, true);
  assert.equal(dmOn.rule, 'direct_message');

  // 2. DM skipped when triggerOnDirectMessage=false and no @me/keyword/allMessages
  const dmOff = evaluateWakeupMatch(
    {
      wakeup: {
        enabled: true,
        mode: 'active-pane',
        triggerOnSelfMention: true,
        triggerOnDirectMessage: false,
        triggerOnAllMessages: false,
        triggerKeywords: [],
        watchedChannelsOnly: false,
        cooldownSec: 0,
      },
    },
    { channel_id: 'D_ANDY', ts: '700.002', user_id: 'U_ANDY', text: '不带at的私信', source: 'socket' },
    { channel: dmChannel, selfIdentity }
  );
  assert.equal(dmOff.matched, false);
  assert.equal(dmOff.reason, 'no_rule_matched');

  // 3. active-pane ignores watchedChannelsOnly=true on manually selected channel; background mode still enforces it
  const activePaneUnwatched = evaluateWakeupMatch(
    {
      wakeup: {
        enabled: true,
        mode: 'active-pane',
        triggerOnSelfMention: true,
        triggerOnDirectMessage: true,
        triggerOnAllMessages: true,
        triggerKeywords: [],
        watchedChannelsOnly: true,
        cooldownSec: 0,
      },
    },
    { channel_id: 'C_PUB', ts: '700.003', user_id: 'U_ANDY', text: '没有@任何人的群消息', source: 'socket' },
    { channel: pubUnwatched, selfIdentity }
  );
  assert.equal(activePaneUnwatched.matched, true);
  assert.equal(activePaneUnwatched.rule, 'all_messages');

  // Self-authored message must still be ignored even with triggerOnAllMessages=true
  const selfAll = evaluateWakeupMatch(
    {
      wakeup: {
        enabled: true,
        mode: 'active-pane',
        triggerOnSelfMention: true,
        triggerOnDirectMessage: true,
        triggerOnAllMessages: true,
        triggerKeywords: [],
        watchedChannelsOnly: false,
        cooldownSec: 0,
      },
    },
    { channel_id: 'C_PUB', ts: '700.004', user_id: 'U_SELF', text: '我自己的回复', source: 'socket' },
    { channel: pubUnwatched, selfIdentity }
  );
  assert.equal(selfAll.matched, false);
  assert.equal(selfAll.reason, 'user_self_message');

  const bgUnwatched = evaluateWakeupMatch(
    {
      wakeup: {
        enabled: true,
        mode: 'send-message',
        triggerOnSelfMention: true,
        triggerOnDirectMessage: true,
        triggerOnAllMessages: true,
        triggerKeywords: [],
        watchedChannelsOnly: true,
        cooldownSec: 0,
      },
    },
    { channel_id: 'C_PUB', ts: '700.005', user_id: 'U_ANDY', text: '后台模式未加星标', source: 'socket' },
    { channel: pubUnwatched, selfIdentity }
  );
  assert.equal(bgUnwatched.matched, false);
  assert.equal(bgUnwatched.reason, 'not_watched_channel');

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

    db.enqueueIdentityInbox({
      identityId: 'bot-clear',
      channelId: 'C_PUB',
      ts: '700.010',
      matchedRule: 'direct_message',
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
    assert.equal(clearRes.structuredContent.changed, 1);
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
  } finally {
    db.close();
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
  }
});

test('v1.7.0 app_select_view returns cached thread immediately, app_sync_thread syncs cleanly, and slackCall fails fast with retries=0', async () => {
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
      ],
      { incrementUnreadForInactive: false }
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

test('v2.0.0 PKCE OAuth flow, rotating token auto-refresh with SQLite lock, token_expired retry, and zero-arg MCP sign-in/out', async () => {
  const {
    PUBLIC_OAUTH_REDIRECT_URI,
    PUBLIC_SLACK_CLIENT_ID,
    buildSlackAuthorizeUrl,
    createOAuthSessionManager,
    ensureFreshUserToken,
    generatePkcePair,
    refreshSlackUserToken,
  } = await import('../src/shared/oauth.mjs');
  const { saveConfig, loadConfig } = await import('../src/shared/config.mjs');
  const { openDatabase } = await import('../src/shared/db.mjs');
  const { postMessage } = await import('../src/shared/slack-api.mjs');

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
    assert.equal(authorizedPayload?.userToken, mockAccessToken);
    assert.equal(authorizedPayload?.refreshToken, mockRefreshToken);
    assert.ok(authorizedPayload?.tokenExpiresAt > Date.now() + 3600 * 1000);
    assert.equal(manager.getStatus().status, 'succeeded');
    assert.equal(manager.getStatus().account?.teamName, 'Example Team');
  } finally {
    manager.cancel();
  }

  // 2. Concurrent ensureFreshUserToken rotates once via SQLite lock, token_expired retries once, invalid_grant records auth_notice
  const tmpRefresh = makeTempDir('slack-sidebar-refresh-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpRefresh;
  const db1 = openDatabase();
  const db2 = openDatabase();
  const origFetch = globalThis.fetch;

  try {
    saveConfig({
      userToken: 'xoxe.xoxp-expiring-1',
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
      ensureFreshUserToken(db1, { fetchFn: mockRefreshFetch }),
      ensureFreshUserToken(db2, { fetchFn: mockRefreshFetch }),
    ]);
    assert.equal(refreshCallCount, 1, 'Cross-process SQLite lock must serialize concurrent refreshes');
    assert.equal(c1.userToken, 'xoxe.xoxp-rotated-2');
    assert.equal(c2.userToken, 'xoxe.xoxp-rotated-2');
    assert.equal(loadConfig().refreshToken, 'xoxe-mock-rotated-2');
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

    const posted = await postMessage(
      db1,
      { ...loadConfig(), tokenExpiresAt: Date.now() + 8 * 3600 * 1000 },
      { channelId: 'C_DEV', text: 'hello' }
    );
    assert.equal(postAttempts, 2);
    assert.equal(posted.ts, '950.001');
    assert.equal(loadConfig().userToken, 'xoxe.xoxp-rotated-3');

    // Terminal invalid_grant records auth_notice cleanly
    await assert.rejects(
      () =>
        ensureFreshUserToken(db1, {
          force: true,
          fetchFn: async () =>
            new Response(JSON.stringify({ ok: false, error: 'invalid_grant' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        }),
      (err) => err?.slackError === 'invalid_grant'
    );
    const notice = db1.getKv('auth_notice', null);
    assert.equal(notice?.code, 'invalid_grant');
    assert.ok(notice?.message.includes('重新登录'));

    // Direct refresh helper sanity check
    const directRot = await refreshSlackUserToken({
      clientId: PUBLIC_SLACK_CLIENT_ID,
      refreshToken: 'xoxe-mock-rotated-3',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ ok: true, access_token: 'xoxe.xoxp-direct', refresh_token: 'xoxe-mock-direct', expires_in: 43200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.equal(directRot.userToken, 'xoxe.xoxp-direct');
  } finally {
    globalThis.fetch = origFetch;
    db1.close();
    db2.close();
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpRefresh, { recursive: true, force: true });
  }

  // 3. MCP zero-arg app_start_oauth + app_sign_out clears both tokens cleanly without leaks
  const tmpData = makeTempDir('slack-sidebar-v200-auth-');
  process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;
  saveConfig({
    userToken: 'xoxe.xoxp-live-secret-token-654321',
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

    const startRes = await rpc.request('tools/call', { name: 'app_start_oauth', arguments: {} });
    const startUrl = new URL(startRes.structuredContent.oauthStatus.authorizeUrl);
    assert.equal(startUrl.searchParams.get('client_id'), PUBLIC_SLACK_CLIENT_ID);
    assert.ok(startUrl.searchParams.get('code_challenge'));
    await rpc.request('tools/call', { name: 'app_cancel_oauth', arguments: {} });

    const getCfg = await rpc.request('tools/call', { name: 'slack_get_config', arguments: {} });
    const getCfgStr = JSON.stringify(getCfg);
    assert.equal(getCfgStr.includes('xoxe.xoxp-live-secret-token-654321'), false);
    assert.equal(getCfgStr.includes('xoxe-mock-live-refresh-token-123456'), false);
    assert.equal(getCfg.structuredContent.values.hasUserToken, true);
    assert.equal(getCfg.structuredContent.values.hasRefreshToken, true);

    const removeRes = await rpc.request('tools/call', {
      name: 'app_remove_identity',
      arguments: { paneId: 'pane-v200', identityId: 'user-default' },
    });
    assert.equal(removeRes.structuredContent.stage, 'unbound');
    assert.equal(removeRes.structuredContent.config.hasUserToken, false);
    assert.equal(removeRes.structuredContent.config.hasRefreshToken, false);
    assert.equal(removeRes.structuredContent.config.tokenExpiresAt, 0);
    assert.equal(removeRes.structuredContent.identities.length, 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('v1.9.0 formatOutgoingMentions, postMessage live mention translation, and UI bootstrap users list', async () => {
  const { formatOutgoingMentions, postMessage } = await import('../src/shared/slack-api.mjs');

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

    const sentRecord = await postMessage(
      db,
      { userToken: 'xoxp-mock-token' },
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

test('v2.0.0 supports message quoting, chat.delete recall, db.deleteMessage reply_count sync, and MCP delete tools', async () => {
  const {
    deleteMessage,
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
    db.setActiveView('C_DEV', null);

    db.upsertMessages(
      [
        { channel_id: 'C_DEV', ts: '200.001', user_id: 'U_ANDY', user_name: 'Andy', text: '主消息', source: 'poll' },
        { channel_id: 'C_DEV', ts: '200.002', thread_ts: '200.001', user_id: 'U_SELF', user_name: 'alice', text: '准备撤回的回复', source: 'sent' },
      ],
      { incrementUnreadForInactive: false }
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
    const liveDel = await deleteMessage(
      db,
      { userToken: 'xoxp-mock' },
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
  const { buildWakeupPrompt } = await import('../src/shared/wakeup-matcher.mjs');

  // 1. Top-level channel message with real Unix epoch shows (HH:mm), cleans Slack mrkdwn, no self_mention noise or bottom prose
  const topPrompt = buildWakeupPrompt(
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
  assert.match(topLines[0], /^\[Slack\] #hiweixiu-dev \| Andy \(\d{2}:\d{2}\)$/);
  assert.equal(
    topLines[1],
    '@lihx 看下 Issue #79 (https://github.com/org/repo/issues/79) 和 https://example.com 通知 #ops @here & 检查 A < B > C'
  );
  assert.equal(topLines[2], '');
  assert.equal(topLines[3], 'ref: channel=C0CPF5AQ2LE ts=1796396875.793469');
  assert.equal(topPrompt.includes('self_mention'), false);
  assert.equal(topPrompt.includes('右侧 Slack'), false);
  assert.equal(topPrompt.includes('·'), false);

  // 2. Thread reply includes (线程回复) and both thread= and ts= in ref
  const threadPrompt = buildWakeupPrompt(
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
    /^\[Slack\] #hiweixiu-dev \(线程回复\) \| Andy \(\d{2}:\d{2}\)$/
  );
  assert.ok(
    threadPrompt.endsWith(
      '\n\nref: channel=C0CPF5AQ2LE thread=1796384395.618729 ts=1796395899.281709'
    )
  );

  // 3. Parent message with thread_ts === ts must be treated as top-level (no (线程回复) or thread=)
  const parentSameTsPrompt = buildWakeupPrompt(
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
  assert.ok(parentSameTsPrompt.endsWith('\n\nref: channel=C0CPF5AQ2LE ts=1796384395.618729'));

  // 4. 1:1 DM & group DM labels avoid #DM:
  const dmPrompt = buildWakeupPrompt(
    {
      channel_id: 'D_ANDY',
      ts: '700.001',
      user_name: 'Andy',
      text: '在吗',
    },
    { id: 'D_ANDY', name: 'DM: Andy', kind: 'im' },
    'direct_message'
  );
  assert.equal(dmPrompt, '[Slack] 私信 | Andy\n在吗\n\nref: channel=D_ANDY ts=700.001');

  const mpimPrompt = buildWakeupPrompt(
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
    '[Slack] 群聊 核心应急群 | Bob [关键词: P0]\n紧急排查\n\nref: channel=G_OPS ts=700.002'
  );

  // 5. Plugin rule rules/AGENTS.md exists with no frontmatter and contains core guidance
  const rulePath = path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md');
  assert.ok(fs.existsSync(rulePath), 'rules/AGENTS.md must exist');
  const ruleText = fs.readFileSync(rulePath, 'utf8');
  assert.equal(ruleText.startsWith('---'), false, 'plugin rule must not have YAML frontmatter');
  assert.ok(ruleText.includes('[Slack]'));
  assert.ok(ruleText.includes('slack_read_messages'));
  assert.ok(ruleText.includes('slack_send_message'));
  assert.equal(ruleText.includes('·'), false);

  // 6. MCP initialize returns instructions mentioning [Slack] and slack_send_message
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
    assert.ok(initRes.instructions.includes('[Slack]'));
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
        ],
        { incrementUnreadForInactive: false }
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


test('v3.0.0 legacy v2 config migration, secret hygiene across summaries/oauth, identity deduplication, and saveConfig preservation', async () => {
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
    // 1. Legacy v2 config.json migrates automatically into identities[]
    const legacyV2 = {
      userToken: 'xoxp-legacy-secret-111111',
      refreshToken: 'xoxe-legacy-refresh-222222',
      tokenExpiresAt: 1800000000000,
      teamName: 'Legacy Team',
      pollIntervalSec: 5,
      wakeup: {
        enabled: true,
        mode: 'send-message',
        targetConversationId: 'conv-legacy-99',
        triggerOnSelfMention: true,
        triggerOnDirectMessage: true,
        triggerOnAllMessages: false,
        triggerKeywords: ['urgent'],
        activeChannelOnly: false,
        cooldownSec: 12,
      },
    };
    fs.writeFileSync(path.join(tmpData, 'config.json'), JSON.stringify(legacyV2), { mode: 0o600 });

    const migrated = loadConfig();
    assert.equal(migrated.schemaVersion, 3);
    assert.equal(migrated.identities.length, 1);
    const defIdent = migrated.identities[0];
    assert.equal(defIdent.id, 'user-default');
    assert.equal(defIdent.kind, 'user');
    assert.equal(defIdent.accessToken, 'xoxp-legacy-secret-111111');
    assert.equal(defIdent.refreshToken, 'xoxe-legacy-refresh-222222');
    assert.equal(defIdent.listenScope, 'all_joined');
    assert.equal(defIdent.boundConversationId, 'conv-legacy-99');
    assert.equal(defIdent.wakeup.enabled, true);
    assert.equal(defIdent.wakeup.cooldownSec, 12);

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
      'xoxp-legacy-secret-111111',
      'xoxe-legacy-refresh-222222',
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

test('v3.0.0 Bot Manifest YAML escaping, App Factory token rotation with SQLite lock, apps.manifest.create retry, and bot OAuth', async () => {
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

test('v3.0.0 reconcileIdentityChannels isolation, baseline cursor_ts suppression, and channel-scoped search', async () => {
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

test('v3.0.0 exclusive identity_leases prevent silent conflict and signal lease_lost on takeover', async () => {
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

test('v3.0.0 3-Bot + 1-Human same-channel flow, raw_json & cursor routing, and maxAutomatedHops breaker + reset', async () => {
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

test('v3.0.0 dual-channel delivery: live lease keeps pending_pane, expired lease with boundConversationId dispatches via agentapi', async () => {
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
      boundConversationId: 'conv-coder-123',
      wakeup: { enabled: true },
    });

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

test('v3.0.0 MCP stdio end-to-end: unbound fresh start, exclusive slack_bind_conversation, multi-identity guard, handshakePrompt, and manifest', async () => {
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

    // 2. app_get_bot_manifest returns YAML, prefilled manifest_json deep-link, and fallback createAppUrl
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
    assert.equal(
      manifestRes.structuredContent.createAppFallbackUrl,
      'https://api.slack.com/apps?new_app=1'
    );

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

    // Seed a 1:1 DM ("im") on bot-pm; Bots MUST still enter wait_channel until joining a group/channel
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
    testDb.reconcileIdentityChannels('bot-pm', ['D_GHOST_DM'], { removeDeparted: false });

    const bindPm = await rpc.request('tools/call', {
      name: 'app_bind_pane_identity',
      arguments: { paneId: 'pane-pm', identityId: 'bot-pm' },
    });
    assert.equal(bindPm.structuredContent.bound, true);
    assert.equal(bindPm.structuredContent.stage, 'wait_channel');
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
    assert.equal(pmAfter.boundConversationId, '');
    assert.equal(leadAfter.boundConversationId, 'conv-1');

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

    // 6. app_unbind_pane_identity preserves boundConversationId unless clearBoundConversation is true for holder pane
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
    assert.equal(leadAfterNonHolder?.boundConversationId, 'conv-1');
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
    assert.equal(leadAfterDefaultUnbind?.boundConversationId, 'conv-1');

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
    assert.equal(leadAfterClearUnbind?.boundConversationId, '');
  } finally {
    testDb.close();
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    delete process.env.SLACK_SIDEBAR_DATA_DIR;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('v3.0.0 listPublicChannelsForIdentity & joinPublicChannelAsIdentity handle sorting and missing_scope', async () => {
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
