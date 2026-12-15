import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPanelPayload, isPanelResult, panelPayload } from '../src/protocol/panel.mjs';

const target = {
  adapter: 'codex', sessionId: '', cwd: '', bin: '', model: '', timeoutSec: 0, autoCreateSession: false,
  permissionMode: 'dontAsk', allowedTools: [], sandbox: 'workspace-write', approveForMe: false,
  trust: false, skipGitRepoCheck: false, extraArgs: [],
};
const identity = {
  id: 'bot-a', kind: 'bot', name: 'A', handle: 'a', aliases: [], teamId: 'T', teamName: 'Team', userId: 'U',
  botId: 'B', appId: '', hasClientCredentials: false, hasAccessToken: true, accessTokenMasked: 'xoxb-****',
  hasRefreshToken: false, refreshTokenMasked: '', tokenExpiresAt: 0, enabled: true, listenScope: 'all_joined',
  boundConversationAt: 0, target, canRemoteSearch: false,
  wakeup: { enabled: true, triggerOnMention: true, triggerOnDirectMessage: false, triggerOnAllMessages: false,
    triggerKeywords: [], maxAutomatedHops: 10, cooldownSec: 0, autoHandshake: true },
  createdAt: 1, updatedAt: 1,
};

test('a panel result that keeps to the protocol passes', () => {
  checkPanelPayload('app_get_bootstrap', {
    stage: 'active', boundIdentity: identity, identities: [identity],
    channels: [{ id: 'C1', name: 'general', kind: 'public_channel', unread_count: 0, extra_column: 1 }],
    activeView: { channelId: 'C1', threadTs: null }, seq: 3,
  });
});

test('an undeclared field, a wrong type or a field the server builds wrongly fails', () => {
  assert.throws(() => checkPanelPayload('app_poll_updates', { seq: 1, surprise: true }), /app_poll_updates: \(root\): Unrecognized key/);
  assert.throws(() => checkPanelPayload('app_poll_updates', { changed: 1 }), /changed: Expected boolean/);
  assert.throws(() => checkPanelPayload('app_get_bootstrap', { boundIdentity: { ...identity, token: 'x' } }), /boundIdentity: Unrecognized key/);
  assert.throws(() => checkPanelPayload('app_get_bootstrap', { stage: 'gone' }), /stage:/);
});

test('rows from SQLite may carry more columns than the protocol names', () => {
  assert.ok(panelPayload.safeParse({ messages: [{ channel_id: 'C1', ts: '1', text: 'hi', edited_ts: '2' }] }).success);
});

test('panel results are the app tools and open_slack_sidebar', () => {
  assert.ok(isPanelResult('app_get_bootstrap'));
  assert.ok(isPanelResult('open_slack_sidebar'));
  assert.ok(!isPanelResult('slack_read_messages'));
});
