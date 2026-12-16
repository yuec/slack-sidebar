// Messages with attachments: which local files the model may send, the upload
// Slack takes in three steps, and what a recall does with the files. The tools
// run in this process over an in-memory transport, with Slack stood in for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.SLACK_SIDEBAR_HOST = 'antigravity';
delete process.env.ANTIGRAVITY_CONVERSATION_ID;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slack-sidebar-outgoing-')));
const tmpData = path.join(tmp, 'data');
const work = path.join(tmp, 'work');
fs.mkdirSync(tmpData);
fs.mkdirSync(work);
process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
const { getDb } = await import('../src/shared/db.mjs');
const { decodePanelFiles, MAX_PANEL_BYTES, readOutgoingFiles } = await import('../src/shared/outgoing-files.mjs');
const { server } = await import('../src/server/context.mjs');
await import('../src/server/tools/messages.mjs');

// A stand-in for Slack that keeps what it was given.
const files = {};
const posted = [];
const calls = [];
// Answers instead of the stand-in, by method.
const refusals = {};
let uploadStatus = 200;
// How many files.info answers come before Slack has posted the message.
let slowAnswers = 0;

const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'files.slack.com') {
    const file = files[url.pathname.split('/').pop()];
    file.bytes = Buffer.from(init.body);
    assert.equal(init.headers.Authorization, undefined);
    return new Response('OK', { status: uploadStatus });
  }
  const method = url.pathname.split('/').pop();
  const isForm = init.body instanceof URLSearchParams;
  const args = isForm ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : Object.fromEntries(url.searchParams);
  calls.push(method);
  if (refusals[method]) return Response.json({ ok: false, error: refusals[method] });
  switch (method) {
    case 'files.getUploadURLExternal': {
      // Slack reads no JSON here.
      assert.ok(isForm);
      if (init.headers.Authorization === 'Bearer xoxp-old') return Response.json({ ok: false, error: 'missing_scope' });
      const id = `F0UP${Object.keys(files).length + 1}`;
      files[id] = { id, name: args.filename, size: Number(args.length), mimetype: 'image/png', user: 'U1', shares: {} };
      return Response.json({ ok: true, file_id: id, upload_url: `https://files.slack.com/upload/v1/${id}` });
    }
    case 'files.completeUploadExternal': {
      const ts = `170000010${posted.length}.000100`;
      posted.push({ ts, ...args });
      for (const { id } of args.files) files[id].shares = { private: { [args.channel_id]: [{ ts }] } };
      return Response.json({ ok: true, files: args.files });
    }
    case 'files.info': {
      const { bytes: _, ...file } = files[args.file] || {};
      if (!file.id) return Response.json({ ok: false, error: 'file_not_found' });
      if (slowAnswers > 0) {
        slowAnswers -= 1;
        file.shares = {};
      }
      return Response.json({ ok: true, file });
    }
    case 'files.delete':
      delete files[args.file];
      return Response.json({ ok: true });
    case 'chat.delete':
      return Response.json({ ok: true });
    case 'users.list':
      return Response.json({ ok: true, members: [] });
    case 'users.info':
      return Response.json({ ok: true, user: { id: args.user, name: 'alice', profile: { display_name: 'Alice' } } });
    default:
      throw new Error(`Unexpected Slack call in outgoing files test: ${method}`);
  }
};

upsertIdentityConfig({ id: 'user-a', kind: 'user', name: 'alice', userId: 'U1', accessToken: 'xoxp-files' });
upsertIdentityConfig({ id: 'user-old', kind: 'user', name: 'olduser', userId: 'U2', accessToken: 'xoxp-old' });

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
const client = new Client({ name: 'outgoing-files-test', version: '1.0.0' });
await client.connect(clientSide);

const call = (name, args) => client.callTool({ name, arguments: args });
const textOf = (res) => res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

function put(name, content = 'plain text', dir = work) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test.beforeEach(() => {
  calls.length = 0;
  slowAnswers = 0;
  uploadStatus = 200;
  for (const key of Object.keys(refusals)) delete refusals[key];
});

test.after(async () => {
  globalThis.fetch = origFetch;
  await client.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('ordinary files are read by path; what is missing, relative, empty or too much is refused', () => {
  const report = put('报告 v2.pdf', '%PDF-1.4');
  const deck = put('deck.key', Buffer.from([0x50, 0x4b, 3, 4, 0, 0]));
  const cert = put('server.pem', '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----');
  const example = put('.env.example', 'TOKEN=');
  assert.deepEqual(readOutgoingFiles([report, deck, cert, example]).map((f) => [f.name, f.bytes.length]), [
    ['报告 v2.pdf', 8], ['deck.key', 6], ['server.pem', 57], ['.env.example', 6],
  ]);
  assert.deepEqual(readOutgoingFiles(undefined), []);

  assert.throws(() => readOutgoingFiles(['notes.txt']), /附件要用绝对路径/);
  assert.throws(() => readOutgoingFiles([path.join(work, 'nope.txt')]), /找不到文件/);
  assert.throws(() => readOutgoingFiles([work]), /找不到文件/);
  assert.throws(() => readOutgoingFiles([put('empty.txt', '')]), /是空文件/);
  assert.throws(() => readOutgoingFiles(Array(11).fill(report)), /最多带 10 个附件/);
  const big = put('big.bin');
  fs.truncateSync(big, 51 * 1024 * 1024);
  assert.throws(() => readOutgoingFiles([big]), /超过 50 MB/);
});

test('files that hold credentials do not leave, by name, by folder, through a link or by their text', () => {
  const byName = [
    '.env', '.env.local', 'prod.env', 'id_ed25519', 'vault.kdbx', '.netrc', '.zsh_history',
    '.ssh/config', '.aws/credentials', '.codex/auth.json', '.config/gcloud/access_tokens.db', 'Library/Keychains/login.txt',
  ];
  for (const name of byName) {
    assert.throws(() => readOutgoingFiles([put(name)]), /可能存有密钥或登录凭证/, name);
  }
  const link = path.join(work, 'cat.png');
  fs.symlinkSync(put('.env.production', 'A=1'), link);
  assert.throws(() => readOutgoingFiles([link]), /「cat\.png」可能存有密钥/);

  const byText = {
    'Slack Token': `token: ${['xoxb', '1234567890', 'abcdefghijklmnop'].join('-')}`,
    私钥: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc',
    'GitHub Token': `gh${'p_'}${'a1B2'.repeat(10)}`,
    'API Key': `key=sk-${'ant-'}${'x'.repeat(30)}`,
    'AWS 密钥': `aws_secret_access_key = ${'k'.repeat(40)}`,
  };
  for (const [kind, text] of Object.entries(byText)) {
    assert.throws(() => readOutgoingFiles([put('app.log', `line one\n${text}\n`)]), new RegExp(`里有 ${kind}，没有发送`), kind);
  }
});

test("the plugin's own data stays, except an attachment it saved from Slack", () => {
  assert.throws(() => readOutgoingFiles([path.join(tmpData, 'config.json')]), /可能存有密钥或登录凭证/);
  assert.throws(() => readOutgoingFiles([put('export.txt', 'x', tmpData)]), /可能存有密钥或登录凭证/);
  const saved = put('files/user-a/F0IMG1/shot.png', 'png', tmpData);
  assert.equal(readOutgoingFiles([saved])[0].name, 'shot.png');
});

test('a panel sends bytes: names lose their path, and the total stays under its limit', () => {
  const data = Buffer.from('hello').toString('base64');
  assert.deepEqual(decodePanelFiles([{ name: '../../a\u0000b.png', data }]), [{ name: 'ab.png', bytes: Buffer.from('hello') }]);
  assert.throws(() => decodePanelFiles([{ name: 'a.png', data: '' }]), /是空文件/);
  const half = Buffer.alloc(MAX_PANEL_BYTES / 2 + 1).toString('base64');
  assert.throws(() => decodePanelFiles([{ name: 'a', data: half }, { name: 'b', data: half }]), /超过 10 MB/);
});

test('slack_send_message uploads its files and shares them in one message, in a thread too', async () => {
  // Slack posts the message a moment after it answered.
  slowAnswers = 1;
  const res = await call('slack_send_message', {
    identityId: 'user-a', channelId: 'C1', threadTs: '1700000001.000100', text: 'two charts @here',
    filePaths: [put('one.png', 'first'), put('two.png', 'second')],
  });
  assert.equal(res.isError, undefined, textOf(res));
  const { ts, ...share } = posted.at(-1);
  assert.deepEqual(share, {
    files: [{ id: 'F0UP1', title: 'one.png' }, { id: 'F0UP2', title: 'two.png' }],
    channel_id: 'C1', initial_comment: 'two charts <!here>', thread_ts: '1700000001.000100',
  });
  assert.deepEqual([files.F0UP1.bytes.toString(), files.F0UP2.bytes.toString()], ['first', 'second']);
  assert.ok(!calls.includes('chat.postMessage'));
  assert.match(textOf(res), new RegExp(`with one\\.png, two\\.png at ts=${ts}`));

  const [row] = getDb().listThreadMessages('C1', '1700000001.000100');
  assert.deepEqual(
    [row.ts, row.text, row.source, row.user_name, row.files.map((f) => f.name)],
    [ts, 'two charts @here', 'agent_sent', 'Alice', ['one.png', 'two.png']]
  );
});

test('a message may be files alone, and one with neither text nor files is refused', async () => {
  await call('slack_send_message', { identityId: 'user-a', channelId: 'C1', filePaths: [put('solo.png')] });
  assert.equal(posted.at(-1).initial_comment, undefined);
  assert.equal(getDb().getMessage('C1', posted.at(-1).ts).text, '[File: solo.png]');

  const before = posted.length;
  const empty = await call('slack_send_message', { identityId: 'user-a', channelId: 'C1' });
  assert.equal(empty.isError, true);
  assert.match(textOf(empty), /cannot be empty/);
  assert.equal(posted.length, before);
});

test('nothing is posted when a file is refused, does not upload, or Slack does not allow it', async () => {
  const before = posted.length;
  const good = put('good.png');
  const secret = await call('slack_send_message', { identityId: 'user-a', channelId: 'C1', text: 'x', filePaths: [good, put('.env')] });
  assert.equal(secret.isError, true);
  assert.match(textOf(secret), /「\.env」可能存有密钥/);
  assert.deepEqual(calls, []);

  uploadStatus = 500;
  const failed = await call('slack_send_message', { identityId: 'user-a', channelId: 'C1', text: 'x', filePaths: [good] });
  assert.match(textOf(failed), /上传「good\.png」失败：HTTP 500/);
  uploadStatus = 200;

  refusals['files.getUploadURLExternal'] = 'file_uploads_disabled';
  const off = await call('slack_send_message', { identityId: 'user-a', channelId: 'C1', text: 'x', filePaths: [good] });
  assert.match(textOf(off), /附件没有发出：这个工作区关闭了上传文件/);
  assert.equal(posted.length, before);
});

test('without files:write both senders say so, and the model learns where to grant it', async () => {
  const before = posted.length;
  const model = await call('slack_send_message', { identityId: 'user-old', channelId: 'C1', text: 'x', filePaths: [put('a.png')] });
  assert.equal(model.isError, true);
  assert.match(textOf(model), /还没有 files:write 权限，附件和文字都没有发出。.*给身份「olduser」点「重新授权」/);

  const panel = await call('app_send_message', {
    identityId: 'user-old', channelId: 'C1', text: 'x', files: [{ name: 'a.png', data: 'aGk=' }],
  });
  assert.deepEqual([panel.isError, panel.structuredContent], [undefined, { missingScope: true }]);
  assert.equal(posted.length, before);
});

test('app_send_message posts what the person picked, and says when Slack is still processing it', async () => {
  const send = { identityId: 'user-a', channelId: 'C1', text: '', files: [{ name: 'pick.png', data: 'aGk=' }] };
  const res = await call('app_send_message', send);
  const { sent, messages } = res.structuredContent;
  assert.deepEqual([sent.source, sent.ts], ['ui_sent', posted.at(-1).ts]);
  assert.deepEqual(messages.find((m) => m.ts === sent.ts).files.map((f) => f.name), ['pick.png']);

  // An identity that may not read files cannot look the message up.
  refusals['files.info'] = 'missing_scope';
  const before = posted.length;
  const pending = await call('app_send_message', send);
  assert.equal(pending.structuredContent.sent, null);
  assert.equal(posted.length, before + 1);

  // The model is told in text alone, which every client passes on.
  const model = await call('slack_send_message', { identityId: 'user-a', channelId: 'C1', filePaths: [put('late.png')] });
  assert.match(textOf(model), /still processing the files.*Do not send it again/);
  assert.equal(model.structuredContent, undefined);
});

test('a recall deletes the files sent with the message, and keeps one that is shared elsewhere', async () => {
  const filePaths = [put('wrong.png'), put('shared.png')];
  const { structuredContent: { message } } = await call('slack_send_message', { identityId: 'user-a', channelId: 'C1', text: 'oops', filePaths });
  const [wrong, shared] = getDb().getMessage('C1', message.ts).files.map((f) => f.id);
  files[shared].shares.public = { C2: [{ ts: '1700000200.000100' }] };

  const res = await call('slack_delete_message', { identityId: 'user-a', channelId: 'C1', ts: message.ts });
  assert.ok(calls.indexOf('chat.delete') < calls.indexOf('files.delete'));
  assert.deepEqual([files[wrong], Boolean(files[shared])], [undefined, true]);
  assert.match(textOf(res), /Still stored in Slack: shared\.png/);
  assert.equal(getDb().getMessage('C1', message.ts), null);
});

test("a recall leaves the files of a message the plugin did not send", async () => {
  files.F0HAND = { id: 'F0HAND', name: 'hand.png', user: 'U1', shares: { private: { C1: [{ ts: '1700000300.000100' }] } } };
  const raw = { ts: '1700000300.000100', user: 'U1', text: '', files: [{ id: 'F0HAND', name: 'hand.png' }] };
  getDb().upsertMessages([{ channel_id: 'C1', ts: raw.ts, user_id: 'U1', text: 'x', source: 'poll', raw_json: JSON.stringify(raw) }]);
  const res = await call('app_delete_message', { identityId: 'user-a', channelId: 'C1', ts: raw.ts });
  assert.deepEqual(res.structuredContent.filesKept, []);
  assert.ok(files.F0HAND);
  assert.deepEqual(calls, ['chat.delete']);
});
