import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALL_HOSTS,
  getActivePollMode,
  getHostProfile,
  listHostAdapters,
  sessionIdFrom,
  threadAdapterOf,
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

// Host differences live in the host profiles. Shared code asks the profile and
// never compares a host's name.
test('shared code never compares host names', () => {
  const names = hosts.map((host) => host.id).join('|');
  const compare = new RegExp(`(===|!==)\\s*'(${names})'|'(${names})'\\s*(===|!==)|\\[\\s*'(${names})'\\s*,`);
  const offenders = [];
  for (const dir of ['src/server', 'src/sidecar', 'src/shared', 'src/cli']) {
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.(mjs|js|ts)$/.test(file)) continue;
      const lines = fs.readFileSync(path.join(root, dir, file), 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (compare.test(line)) offenders.push(`${dir}/${file}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(offenders, []);
});
