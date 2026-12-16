// A Bot added by its xoxb- token: what its token lacks, and getting it through
// the manager app or by hand. The tools run in this process over an in-memory
// transport, with a stand-in for Slack that keeps who manages and holds what.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.SLACK_SIDEBAR_HOST = 'antigravity';
delete process.env.ANTIGRAVITY_CONVERSATION_ID;
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-sidebar-scopes-'));
process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { getSafeConfigSummary, loadConfig, removeIdentityConfig, saveAppFactoryConfig, saveAppManager, upsertIdentityConfig } = await import('../src/shared/config.mjs');
const { getDb } = await import('../src/shared/db.mjs');
const { BOT_OAUTH_SCOPES } = await import('../src/shared/oauth.mjs');
const { server } = await import('../src/server/context.mjs');
await import('../src/server/tools/onboarding.mjs');

const LATER = ['channels:manage', 'files:read', 'files:write', 'groups:write'];
const EARLIER = BOT_OAUTH_SCOPES.filter((s) => !LATER.includes(s));

// What each token was granted, each Bot's app, and each app's manifest.
// undefined: Slack sends no x-oauth-scopes header.
const granted = {
  'xoxb-test-pm': EARLIER,
  'xoxb-test-qa': BOT_OAUTH_SCOPES,
  'xoxb-test-quiet': undefined,
};
const apps = { pm: 'A0PM', qa: 'A0QA', quiet: 'A0QUIET' };
const manifests = {
  A0PM: {
    display_information: { name: 'PM' },
    features: { slash_commands: [{ command: '/pm' }] },
    oauth_config: { scopes: { bot: [...EARLIER, 'reactions:read'], user: ['search:read'] } },
  },
};
// Answers instead of the stand-in, by method.
const refusals = {};
const calls = [];

// The manager side of Slack: configuration tokens, the manager apps made with
// them, their user tokens, and which manager an app belongs to.
const configTokens = new Set(['xoxe.xoxp-factory']);
const configRefreshTokens = { 'xoxe-1-good': 'xoxe.xoxp-rotated' };
const managers = {};
const managerTokens = {};
const managedBy = {};
// The token each app's install answers with.
const installedToken = {};
let tokenCount = 0;

function issueManagerToken(appId) {
  tokenCount += 1;
  const token = `xoxe.xoxp-manager-${tokenCount}`;
  managerTokens[token] = appId;
  return { access_token: token, refresh_token: `xoxe-1-manager-${tokenCount}`, expires_in: 43200 };
}

const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === '127.0.0.1') return origFetch(input, init);
  const method = url.pathname.split('/').pop();
  const token = String(init.headers?.Authorization || '').replace('Bearer ', '');
  const bot = token.split('-').pop();
  const isForm = String(init.headers?.['Content-Type'] || '').includes('form-urlencoded');
  const body = !init.body ? {} : isForm ? Object.fromEntries(new URLSearchParams(init.body)) : JSON.parse(init.body);
  calls.push({ method, token, body });
  const no = (error, more = {}) => Response.json({ ok: false, error, ...more });
  if (refusals[method]) return refusals[method]();
  const manager = managerTokens[token];
  if (/^apps\./.test(method) && !manager && !configTokens.has(token)) return no('token_revoked');
  switch (method) {
    case 'auth.test': {
      const scopes = granted[token];
      return Response.json(
        { ok: true, user_id: 'U' + bot, bot_id: 'B' + bot, user: bot, team_id: 'T1', team: 'Acme' },
        { headers: scopes ? { 'x-oauth-scopes': scopes.join(',') } : {} }
      );
    }
    case 'bots.info':
      return Response.json({ ok: true, bot: { id: url.searchParams.get('bot'), app_id: apps[bot] } });
    case 'users.list':
      return Response.json({ ok: true, members: [] });
    case 'users.conversations':
      return Response.json({
        ok: true,
        channels: [
          { id: 'C1', name: 'general', is_member: true },
          { id: 'C2', name: 'random', is_member: true },
        ],
      });
    case 'conversations.history':
      return Response.json({ ok: true, messages: [] });
    case 'tooling.tokens.rotate': {
      const next = configRefreshTokens[body.refresh_token];
      if (!next) return no('invalid_refresh_token');
      configTokens.add(next);
      return Response.json({
        ok: true, token: next, refresh_token: body.refresh_token, team_id: 'T1', user_id: 'UME', exp: Math.floor(Date.now() / 1000) + 43200,
      });
    }
    case 'apps.manifest.create': {
      const appId = `A0MANAGER${Object.keys(managers).length + 1}`;
      managers[appId] = { clientId: `9.${appId}`, clientSecret: `secret-${appId}` };
      manifests[appId] = JSON.parse(body.manifest);
      const { clientId, clientSecret } = managers[appId];
      return Response.json({ ok: true, app_id: appId, credentials: { client_id: clientId, client_secret: clientSecret } });
    }
    case 'oauth.v2.access': {
      const appId = Object.keys(managers).find((id) => managers[id].clientId === body.client_id);
      if (!appId || managers[appId].clientSecret !== body.client_secret) return no('bad_client_secret');
      // PKCE is for apps that turned it on; the manager app does not.
      if (body.code_verifier) return no('invalid_grant_type');
      if (body.grant_type === 'refresh_token') return Response.json({ ok: true, ...issueManagerToken(appId) });
      return Response.json({ ok: true, team: { id: 'T1', name: 'Acme' }, authed_user: { id: 'UME', ...issueManagerToken(appId) } });
    }
    case 'apps.manifest.export':
      if (!manifests[body.app_id]) return no('app_not_found');
      if (manager && managedBy[body.app_id] !== manager) return no('app_not_owned_by_manager_app');
      return Response.json({ ok: true, manifest: structuredClone(manifests[body.app_id]) });
    case 'apps.manifest.update':
      if (manager && managedBy[body.app_id] !== manager) return no('app_not_owned_by_manager_app');
      manifests[body.app_id] = JSON.parse(body.manifest);
      return Response.json({ ok: true, app_id: body.app_id, permissions_updated: true });
    case 'apps.connectManager':
      if (managedBy[body.app_id]) {
        return no(managedBy[body.app_id] === manager ? 'app_already_managed' : 'app_managed_by_other_manager_app');
      }
      managedBy[body.app_id] = manager;
      return Response.json({ ok: true });
    case 'apps.managedInstall': {
      if (managedBy[body.app_id] !== manager) return no('invalid_app');
      const botToken = installedToken[body.app_id];
      if (botToken) granted[botToken] = manifests[body.app_id].oauth_config.scopes.bot;
      return Response.json({ ok: true, app_id: body.app_id, team_id: 'T1', api_access_tokens: botToken ? { bot_access_token: botToken } : {} });
    }
    default:
      throw new Error(`Unexpected call to ${method}`);
  }
};

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
const client = new Client({ name: 'scopes-test', version: '1.0.0' });
await client.connect(clientSide);

const call = (name, args) => client.callTool({ name, arguments: args });
const methods = () => calls.splice(0).map((c) => c.method);
const gapOf = (res) => res.structuredContent.boundIdentity.scopeGap;
const FOUND = {
  missing: LATER,
  uses: ['读取图片和文件', '发送图片和文件', '退出频道'],
  step: 'found',
  note: '',
  pageUrl: '',
};

test.after(async () => {
  globalThis.fetch = origFetch;
  await client.close();
  fs.rmSync(tmpData, { recursive: true, force: true });
});

let botId = '';

test('importing a token that lacks scopes still binds the Bot, and says what it cannot do', async () => {
  const res = await call('app_add_bot_token', { paneId: 'p1', name: 'Product', botToken: 'xoxb-test-pm' });
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.stage, 'active');
  botId = res.structuredContent.boundIdentity.id;
  assert.deepEqual(gapOf(res), FOUND);
  // Importing changes nothing in Slack.
  assert.ok(!methods().some((m) => m.startsWith('apps.')));

  const full = await call('app_add_bot_token', { paneId: 'p2', botToken: 'xoxb-test-qa' });
  assert.equal(gapOf(full), null);
});

const prepare = async (identityId, args = {}) => gapOf(await call('app_prepare_bot_scopes', { identityId, ...args }));
const saved = (identityId) => loadConfig().identities.find((i) => i.id === identityId);
const APP_PAGE = 'https://api.slack.com/apps/A0PM/oauth';

// What the person does in the browser: Slack sends them back to this machine.
function answerSlack(pageUrl, answer) {
  const state = new URL(pageUrl).searchParams.get('state');
  const query = new URLSearchParams({ state, ...answer });
  return origFetch(`http://127.0.0.1:${state.split('.')[1]}/oauth/callback?${query}`).then((res) => res.text());
}

test('with no configuration token it asks for one, or leaves the scopes to the person', async () => {
  calls.length = 0;
  assert.deepEqual(await prepare(botId), { ...FOUND, step: 'token', note: '补上权限要先保存一个 Slack 配置令牌。' });
  assert.deepEqual(await prepare(botId, { byHand: true }), { ...FOUND, step: 'manual', pageUrl: APP_PAGE });
  assert.deepEqual(methods(), ['auth.test', 'bots.info', 'auth.test', 'bots.info']);
});

test('by hand: the scopes are added to the app, and the person installs it', async () => {
  saveAppFactoryConfig({ configToken: 'xoxe.xoxp-factory' });
  refusals['apps.manifest.export'] = () => Response.json({ ok: false, error: 'no_permission' });
  const denied = await prepare(botId, { byHand: true });
  assert.deepEqual([denied.step, denied.pageUrl], ['manual', APP_PAGE]);
  assert.match(denied.note, /no_permission/);
  refusals['apps.manifest.export'] = () => new Response('', { status: 429 });
  const limited = await prepare(botId, { byHand: true });
  assert.deepEqual([limited.step, limited.pageUrl], ['found', '']);
  assert.match(limited.note, /过一分钟再试/);
  delete refusals['apps.manifest.export'];

  const before = structuredClone(manifests.A0PM);
  calls.length = 0;
  assert.deepEqual(await prepare(botId, { byHand: true }), { ...FOUND, step: 'reinstall', pageUrl: APP_PAGE });
  assert.deepEqual(calls.map((c) => [c.method, c.token]), [
    ['auth.test', 'xoxb-test-pm'],
    ['bots.info', 'xoxb-test-pm'],
    ['apps.manifest.export', 'xoxe.xoxp-factory'],
    ['apps.manifest.update', 'xoxe.xoxp-factory'],
  ]);
  assert.deepEqual(manifests.A0PM, {
    display_information: { name: 'PM' },
    features: { slash_commands: [{ command: '/pm' }] },
    oauth_config: { scopes: { bot: [...EARLIER, 'reactions:read', ...LATER], user: ['search:read'] } },
  });
  assert.deepEqual(managedBy, {});

  // Nobody installed the app yet: the token holds what it held.
  const check = async () => gapOf(await call('app_check_bot_scopes', { identityId: botId }));
  assert.equal((await check()).step, 'reinstall');
  // A part of it granted leaves the rest to do.
  granted['xoxb-test-pm'] = [...EARLIER, 'files:read'];
  const part = await check();
  assert.deepEqual([part.missing, part.uses, part.step], [['channels:manage', 'files:write', 'groups:write'], ['发送图片和文件', '退出频道'], 'reinstall']);
  // The same token, once the app was installed again.
  granted['xoxb-test-pm'] = [...BOT_OAUTH_SCOPES, 'reactions:read'];
  const seq = getDb().getSyncSeq();
  assert.equal(await check(), null);
  assert.ok(getDb().getSyncSeq() > seq);

  manifests.A0PM = before;
  granted['xoxb-test-pm'] = EARLIER;
});

test('one Allow: the manager app adopts the app, adds the scopes and installs it', async () => {
  installedToken.A0PM = 'xoxb-test-pm';
  calls.length = 0;
  const gap = await prepare(botId);
  assert.equal(gap.step, 'allow');
  assert.deepEqual(methods(), ['auth.test', 'bots.info', 'apps.manifest.create']);
  // Nothing happened to the Bot's app before the person allowed it.
  assert.deepEqual(managedBy, {});
  const page = new URL(gap.pageUrl);
  assert.equal(page.origin + page.pathname, 'https://slack.com/oauth/v2/authorize');
  assert.deepEqual(
    ['client_id', 'scope', 'user_scope', 'code_challenge', 'redirect_uri'].map((k) => page.searchParams.get(k)),
    [
      '9.A0MANAGER1', null, 'app_configurations:read,app_configurations:write,managed_apps:install', null,
      manifests.A0MANAGER1.oauth_config.redirect_urls[0],
    ]
  );

  // Asking again keeps the page that is open, and makes no second manager.
  assert.equal((await prepare(botId)).pageUrl, gap.pageUrl);
  calls.length = 0;
  assert.match(await answerSlack(gap.pageUrl, { code: 'c1' }), /权限已经补上/);
  assert.deepEqual(calls.map((c) => [c.method, c.token]), [
    ['oauth.v2.access', ''],
    ['apps.manifest.export', 'xoxe.xoxp-manager-1'],
    ['apps.connectManager', 'xoxe.xoxp-manager-1'],
    ['apps.manifest.export', 'xoxe.xoxp-manager-1'],
    ['apps.manifest.update', 'xoxe.xoxp-manager-1'],
    ['apps.managedInstall', 'xoxe.xoxp-manager-1'],
    ['auth.test', 'xoxb-test-pm'],
  ]);
  assert.equal(managedBy.A0PM, 'A0MANAGER1');
  assert.deepEqual(manifests.A0PM.oauth_config.scopes, {
    bot: [...EARLIER, 'reactions:read', ...LATER], user: ['search:read'],
  });
  // The panel finds it on its next look.
  assert.equal(gapOf(await call('app_check_bot_scopes', { identityId: botId })), null);
});

test('the next Bot needs no Allow, and gets the new token Slack issued', async () => {
  Object.assign(granted, { 'xoxb-test-coder': EARLIER, 'xoxb-test-lead': EARLIER });
  Object.assign(apps, { coder: 'A0CODER', lead: 'A0LEAD' });
  const manifest = () => ({ oauth_config: { scopes: { bot: [...EARLIER] } } });
  Object.assign(manifests, { A0CODER: manifest(), A0LEAD: manifest() });
  installedToken.A0CODER = 'xoxb-fresh-coder';
  const add = async (name) => {
    const res = await call('app_add_bot_token', { paneId: `p-${name}`, botToken: `xoxb-test-${name}` });
    return res.structuredContent.boundIdentity.id;
  };
  const coder = await add('coder');
  const updatedAt = saved(coder).updatedAt;
  await new Promise((r) => setTimeout(r, 2));
  // The manager's own token expires: it is renewed with the client secret.
  saveAppManager('T1', { tokenExpiresAt: Date.now() });
  calls.length = 0;
  const res = await call('app_prepare_bot_scopes', { identityId: coder });
  assert.equal(gapOf(res), null);
  assert.ok(res.structuredContent.boundIdentity.updatedAt > updatedAt);
  assert.deepEqual(calls.map((c) => c.method).slice(0, 3), ['auth.test', 'bots.info', 'oauth.v2.access']);
  assert.ok(!methods().includes('apps.manifest.create'));
  assert.equal(saved(coder).accessToken, 'xoxb-fresh-coder');
  assert.equal(loadConfig().appManagers.T1.accessToken, 'xoxe.xoxp-manager-2');

  // Installed, but the token it has did not change: the person looks it up.
  const lead = await add('lead');
  assert.deepEqual(await prepare(lead), {
    ...FOUND,
    step: 'reinstall',
    note: '应用已经重新安装，但还没检测到新权限。',
    pageUrl: 'https://api.slack.com/apps/A0LEAD/oauth',
  });
  // Again: the app is managed already, so nothing connects it twice.
  calls.length = 0;
  await prepare(lead);
  assert.ok(!methods().includes('apps.connectManager'));
  // An expiring token is not kept: nothing could renew it.
  installedToken.A0LEAD = 'xoxe.xoxb-1-lead';
  assert.equal((await prepare(lead)).step, 'reinstall');
  assert.equal(saved(lead).accessToken, 'xoxb-test-lead');
});

test('where the manager may not install the app, the install is left to the person', async () => {
  const lead = loadConfig().identities.find((i) => i.accessToken === 'xoxb-test-lead').id;
  const page = 'https://api.slack.com/apps/A0LEAD/oauth';
  refusals['apps.managedInstall'] = () => Response.json({ ok: false, error: 'app_approval_request_eligible' });
  let gap = await prepare(lead);
  assert.deepEqual([gap.step, gap.note, gap.pageUrl], ['reinstall', '你的工作区要管理员批准，才能安装应用。', page]);
  delete refusals['apps.managedInstall'];

  managedBy.A0LEAD = 'A0OTHER';
  gap = await prepare(lead);
  assert.deepEqual([gap.step, gap.note, gap.pageUrl], ['reinstall', '它的应用已经归另一个管理应用管。', page]);

  delete managedBy.A0LEAD;
  refusals['apps.connectManager'] = () => Response.json({ ok: false, error: 'ratelimited' });
  gap = await prepare(lead);
  assert.equal(gap.step, 'found');
  assert.match(gap.note, /过一分钟再试/);
  delete refusals['apps.connectManager'];
});

test('a manager Slack no longer takes is allowed again, and a deleted one is made anew', async () => {
  const lead = loadConfig().identities.find((i) => i.accessToken === 'xoxb-test-lead').id;
  installedToken.A0LEAD = 'xoxb-test-lead';
  delete managerTokens[loadConfig().appManagers.T1.accessToken];
  let gap = await prepare(lead);
  assert.equal(gap.step, 'allow');
  assert.equal(new URL(gap.pageUrl).searchParams.get('client_id'), '9.A0MANAGER1');

  // The person says no. Nothing changed, and asking again opens a new page.
  assert.match(await answerSlack(gap.pageUrl, { error: 'access_denied' }), /access_denied/);
  assert.equal(managedBy.A0LEAD, undefined);

  saveAppManager('T1', { accessToken: '' });
  delete manifests.A0MANAGER1;
  gap = await prepare(lead);
  assert.equal(new URL(gap.pageUrl).searchParams.get('client_id'), '9.A0MANAGER2');
  assert.match(await answerSlack(gap.pageUrl, { code: 'c2' }), /权限已经补上/);
  assert.equal(managedBy.A0LEAD, 'A0MANAGER2');
  assert.equal(gapOf(await call('app_check_bot_scopes', { identityId: lead })), null);
});

test('a configuration token Slack ended is renewed, or asked for again', async () => {
  granted['xoxb-test-ops'] = EARLIER;
  apps.ops = 'A0OPS';
  manifests.A0OPS = { oauth_config: { scopes: { bot: [...EARLIER] } } };
  const added = await call('app_add_bot_token', { paneId: 'p-ops', botToken: 'xoxb-test-ops' });
  const ops = added.structuredContent.boundIdentity.id;
  const kept = loadConfig().appManagers.T1;
  saveAppManager('T1', null);

  configTokens.clear();
  saveAppFactoryConfig({ configToken: 'xoxe.xoxp-ended', configRefreshToken: 'xoxe-1-ended', expiresAt: Date.now() + 3600_000, teamId: 'T1' });
  assert.deepEqual(await prepare(ops), { ...FOUND, step: 'token', note: '保存的 Slack 配置令牌已失效，请换一个新的。' });
  const byHand = await prepare(ops, { byHand: true });
  assert.deepEqual([byHand.step, byHand.note], ['manual', '保存的 Slack 配置令牌已失效，面板不能替它加权限。']);

  saveAppFactoryConfig({ configRefreshToken: 'xoxe-1-good' });
  assert.equal((await prepare(ops)).step, 'allow');
  assert.equal(loadConfig().appFactory.configToken, 'xoxe.xoxp-rotated');

  saveAppManager('T1', null);
  saveAppFactoryConfig({ teamId: 'T2' });
  assert.deepEqual(await prepare(ops), { ...FOUND, step: 'token', note: '保存的 Slack 配置令牌属于另一个工作区。' });

  // A token saved alone replaces the pair: the old refresh token is not its own.
  await call('app_save_app_factory', { configToken: 'xoxe.xoxp-alone' });
  assert.deepEqual(loadConfig().appFactory, {
    configToken: 'xoxe.xoxp-alone', configRefreshToken: '', expiresAt: 0, teamId: '', userId: '',
  });

  // Clearing the configuration token keeps the manager: its apps have no other.
  saveAppManager('T1', kept);
  await call('app_save_app_factory', { clear: true });
  assert.deepEqual(loadConfig().appManagers.T1, kept);
  assert.ok(!JSON.stringify(getSafeConfigSummary()).includes(kept.clientSecret));
});

test('a Bot removed before the person allowed is left alone', async () => {
  configTokens.add('xoxe.xoxp-factory');
  saveAppFactoryConfig({ configToken: 'xoxe.xoxp-factory' });
  saveAppManager('T1', { accessToken: '' });
  const ops = loadConfig().identities.find((i) => i.accessToken === 'xoxb-test-ops').id;
  const gap = await prepare(ops);
  assert.equal(gap.step, 'allow');
  removeIdentityConfig(ops);
  await answerSlack(gap.pageUrl, { code: 'c3' });
  assert.equal(managedBy.A0OPS, undefined);
  assert.equal(saved(ops), undefined);
});

test('a new token replaces the old one, keeps the open channel, and has to be the same Bot', async () => {
  const db = getDb();
  db.setLastIdentityView(botId, 'C2', null);
  const other = await call('app_add_bot_token', {
    paneId: 'p1', name: 'Product', botToken: 'xoxb-test-qa', existingIdentityId: botId,
  });
  assert.equal(other.isError, true);
  assert.equal(other.content[0].text, '这个 Token 属于 @qa，不是 @Product。');
  assert.equal(saved(botId).accessToken, 'xoxb-test-pm');

  granted['xoxb-new-pm'] = BOT_OAUTH_SCOPES;
  const same = await call('app_add_bot_token', {
    paneId: 'p1', name: 'Product', botToken: 'xoxb-new-pm', existingIdentityId: botId,
  });
  assert.equal(same.structuredContent.boundIdentity.id, botId);
  assert.equal(same.structuredContent.boundIdentity.name, 'Product');
  assert.equal(same.structuredContent.activeView.channelId, 'C2');
  assert.equal(gapOf(same), null);
  assert.equal(saved(botId).accessToken, 'xoxb-new-pm');
});

test('when Slack does not name the scopes, nothing is claimed to be missing or complete', async () => {
  const res = await call('app_add_bot_token', { paneId: 'p3', botToken: 'xoxb-test-quiet' });
  assert.equal(gapOf(res), null);
  const check = await call('app_check_bot_scopes', { identityId: res.structuredContent.boundIdentity.id });
  assert.equal(check.isError, true);
  assert.match(check.content[0].text, /没有说明这个 Token 有哪些权限/);
});

test('an identity that can authorize again is left to that', async () => {
  upsertIdentityConfig({
    id: 'bot-factory', kind: 'bot', name: 'Factory', userId: 'UF', teamId: 'T1', accessToken: 'xoxb-test-factory',
    appId: 'A0F', clientId: '1.2', clientSecret: 'test-secret',
  });
  upsertIdentityConfig({ id: 'user-a', kind: 'user', name: 'alice', userId: 'UA', teamId: 'T1', accessToken: 'xoxp-test-a' });
  calls.length = 0;
  for (const identityId of ['bot-factory', 'user-a']) {
    const res = await call('app_prepare_bot_scopes', { identityId });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /重新授权/);
  }
  assert.deepEqual(calls, []);
});

test('removing a Bot forgets its gap', async () => {
  const db = getDb();
  db.setKv(`bot_scope_gap:${botId}`, { missing: ['files:read'] });
  db.purgeIdentityState(botId);
  assert.equal(db.getKv(`bot_scope_gap:${botId}`, null), null);
});
