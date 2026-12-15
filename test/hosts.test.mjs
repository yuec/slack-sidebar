import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { packageEntries, packageShared } from '../scripts/package-layout.mjs';
import {
  ALL_HOSTS,
  APP_TITLE,
  describeHostOptions,
  getActivePollMode,
  getHostAdapter,
  getHostProfile,
  listHostAdapters,
  normalizeIdentityTarget,
  registerHostAdapter,
  sessionIdFrom,
  threadAdapterOf,
  unregisterHostAdapter,
} from '../src/hosts/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hosts = listHostAdapters();

// Every host passes the same checks. A new host is ready once it does.
for (const host of hosts) {
  test(`${host.id} declares a complete host profile`, () => {
    assert.equal(getHostProfile(host.id), host);
    assert.ok(['managed', 'embedded', 'external'].includes(host.pollMode), 'pollMode');
    assert.equal(getActivePollMode({ env: { SLACK_SIDEBAR_HOST: host.id } }), host.pollMode);
    assert.ok(['meta', 'env', 'none'].includes(host.session.from), 'session.from');
    assert.equal(typeof host.opensSystemBrowser, 'boolean');
    assert.ok(['mcp-app', 'native'].includes(host.panel), 'panel');
    assert.ok(host.bindingInstruction.startsWith('1. '), 'bindingInstruction');
    assert.equal(typeof host.manifestPath, 'string');
    assert.ok(host.package?.dir?.startsWith('plugins/'), 'package.dir');
    assert.ok(fs.existsSync(path.join(root, host.package.manifest)), 'package.manifest');
    assert.ok(fs.existsSync(path.join(root, host.package.mcpConfig)), 'package.mcpConfig');
    for (const [from] of host.package.copies || []) assert.ok(fs.existsSync(path.join(root, from)), 'copies ' + from);
    for (const fn of ['resolveBinary', 'buildInvocation', 'parseOutput', 'buildUiToolMeta']) {
      assert.equal(typeof host[fn], 'function', fn);
    }
    if (host.createPollingGuard) assert.equal(host.pollMode, 'managed', 'a polling guard is for a managed poller');
    if (host.handshakePrompt) {
      const text = host.handshakePrompt({ id: 'bot-x', kind: 'bot', name: 'X', target: { adapter: host.id } });
      assert.match(text, /\[Slack Identity Bound\]/);
    }
  });

  test(`${host.id} keeps its built package files out of git`, () => {
    const inPackage = (file) => path.posix.join(host.package.dir, file);
    const built = [...packageEntries, ...packageShared, ...(host.package.copies || []).map(([, to]) => to)].map(inPackage);
    const kept = (host.package.files || []).map(inPackage);
    const ignored = spawnSync('git', ['check-ignore', '--no-index', ...built, ...kept], { cwd: root, encoding: 'utf8' })
      .stdout.split('\n').filter(Boolean);
    assert.deepEqual(ignored.sort(), [...built].sort());
  });

  test(`${host.id} finds its CLI where its profile says`, (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'host-bin-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const exe = (file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
      return file;
    };
    const { binary } = host;
    const onPath = exe(path.join(home, 'path-bin', binary.name));
    const env = { PATH: path.dirname(onPath) };
    // An app bundle on this machine may be a candidate; without one the bare name is reported missing.
    const bare = host.resolveBinary('', { homeDir: home, env: { PATH: '' } });
    if (!bare.found) assert.deepEqual(bare, { bin: binary.name, found: false, source: 'fallback' });
    assert.deepEqual(host.resolveBinary('', { homeDir: home, env }), { bin: onPath, found: true, source: 'path' });
    const own = exe(path.join(home, 'own', binary.name));
    assert.equal(host.resolveBinary('', { homeDir: home, env: { ...env, [binary.envVar]: own } }).source, 'env');
    assert.equal(host.resolveBinary(own, { homeDir: home, env }).source, 'target_override');
    const first = [...(binary.candidates?.({ homeDir: home, env }) || [])].find((c) => c.path.startsWith(home));
    if (first) {
      exe(first.path);
      assert.equal(host.resolveBinary('', { homeDir: home, env }).source, binary.candidatesFirst ? first.source : 'path');
    }
  });

  test(`${host.id} reads the session where it says it does`, () => {
    const extra = { _meta: { threadId: ' thread-1 ' } };
    const env = host.session.envVar ? { [host.session.envVar]: 'session-1' } : {};
    const expected = { meta: 'thread-1', env: 'session-1', none: '' }[host.session.from];
    assert.equal(sessionIdFrom(host, extra, env), expected);
    assert.equal(threadAdapterOf(host), host.id);
  });
}

test('the all-hosts mode is a fixed profile, and an unknown host is an error', () => {
  assert.equal(getHostProfile('all'), ALL_HOSTS);
  assert.ok(ALL_HOSTS.servesAllHosts);
  assert.equal(threadAdapterOf(ALL_HOSTS), 'codex');
  assert.throws(() => getHostProfile('claude-desktop'), /Unknown host "claude-desktop"/);
  assert.throws(() => getActivePollMode({ env: { SLACK_SIDEBAR_HOST: 'nope' } }), /Unknown host/);
  assert.equal(getActivePollMode({ env: { SLACK_SIDEBAR_HOST: 'nope', SLACK_SIDEBAR_POLL_MODE: 'disabled' } }), 'disabled');
  assert.equal(getActivePollMode({ env: { SLACK_SIDEBAR_DISPATCH: '1' } }), 'disabled');
});

// A host's delivery settings are its own: declared once, kept on every target,
// and listed for the panel and the CLI.
test('a host declares its own delivery options', () => {
  const base = {
    pollMode: 'embedded', binary: { name: 'demo' },
    buildInvocation() {}, parseOutput() {}, buildUiToolMeta: () => ({}),
  };
  const trialLevel = {
    type: 'enum', label: 'Level', default: 'low', panel: true,
    values: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
  };
  registerHostAdapter({ ...base, id: 'demo-options', options: { trialLevel } });
  try {
    assert.equal(normalizeIdentityTarget({ adapter: 'demo-options' }).trialLevel, 'low');
    assert.equal(normalizeIdentityTarget({ adapter: 'demo-options', trialLevel: ' high ' }).trialLevel, 'high');
    assert.equal(normalizeIdentityTarget({ adapter: 'demo-options', trialLevel: 'max' }).trialLevel, 'low');
    // Another host's target keeps the option too, so switching adapters loses nothing.
    assert.equal(normalizeIdentityTarget({ adapter: 'codex', trialLevel: 'high' }).trialLevel, 'high');
    assert.deepEqual(describeHostOptions(getHostAdapter('demo-options')), [{
      key: 'trialLevel', type: 'enum', label: 'Level', default: 'low', panel: true,
      values: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
    }]);
    const bad = (options) => () => registerHostAdapter({ ...base, id: 'demo-bad', options });
    assert.throws(bad({ trialLevel: { type: 'text', label: 'Level' } }), /differs/);
    assert.throws(bad({ cwd: { type: 'text', label: 'Folder' } }), /reuses a target field/);
    assert.throws(bad({ level: { type: 'enum', label: 'Level', default: 'x', values: [] } }), /include its default/);
    assert.equal(getHostAdapter('demo-bad'), null);
  } finally {
    unregisterHostAdapter('demo-options');
  }
});

// Each host's plugin names its host. Without a name nothing runs as some host.
test('there is no default host', () => {
  const saved = process.env.SLACK_SIDEBAR_HOST;
  delete process.env.SLACK_SIDEBAR_HOST;
  try {
    assert.throws(() => getHostProfile(''), /No host given/);
    assert.equal(getHostAdapter(''), null);
    assert.equal(normalizeIdentityTarget({}).adapter, '');
    for (const host of [...hosts, ALL_HOSTS]) {
      process.env.SLACK_SIDEBAR_HOST = host.id;
      assert.equal(normalizeIdentityTarget({}).adapter, threadAdapterOf(host));
    }
  } finally {
    if (saved === undefined) delete process.env.SLACK_SIDEBAR_HOST;
    else process.env.SLACK_SIDEBAR_HOST = saved;
  }
  const env = { ...process.env, SLACK_SIDEBAR_POLL_MODE: 'disabled' };
  delete env.SLACK_SIDEBAR_HOST;
  const server = spawnSync(process.execPath, [path.join(root, 'src/server/mcp-server.mjs')], { env, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(server.status, 0);
  assert.match(server.stderr, /No host given/);
});

// Host differences live in the host profiles. Shared code asks the profile and
// never compares a host's name or falls back to one.
test('shared code never compares host names', () => {
  const names = hosts.map((host) => host.id).join('|');
  const compare = new RegExp(`(===|!==|\\|\\||\\?\\?)\\s*'(${names})'|'(${names})'\\s*(===|!==)|\\[\\s*'(${names})'\\s*,`);
  const offenders = [];
  for (const dir of ['src/server', 'src/sidecar', 'src/shared', 'src/cli', 'src/client', 'src/protocol', 'src/ui']) {
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.(mjs|js|ts|tsx)$/.test(file)) continue;
      const lines = fs.readFileSync(path.join(root, dir, file), 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (compare.test(line)) offenders.push(`${dir}/${file}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(offenders, []);
});

test('every host shows one name and one MCP server name', () => {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  for (const { id, package: pkg } of hosts) {
    const meta = read(pkg.manifest);
    const shown = meta.displayName ?? meta.extensions?.['com.openai']?.interface?.displayName;
    assert.equal(shown, APP_TITLE, id);
    const config = read(pkg.mcpConfig);
    assert.deepEqual(Object.keys(config.mcpServers || config), ['slack-sidebar'], id);
  }
  const panelClient = fs.readFileSync(path.join(root, 'src/client/panel-client.ts'), 'utf8');
  assert.match(panelClient, new RegExp(`export const APP_TITLE = '${APP_TITLE}'`));
});
