// Files attached to Slack messages: what every reader lists, and the two tools
// that fetch them (slack_read_file for the model, app_get_file_preview for a
// panel). The tools run in this process over an in-memory transport, with
// Slack's API and file hosts stood in for by a fetch mock.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.SLACK_SIDEBAR_HOST = 'antigravity';
delete process.env.ANTIGRAVITY_CONVERSATION_ID;
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-sidebar-files-'));
process.env.SLACK_SIDEBAR_DATA_DIR = tmpData;

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { upsertIdentityConfig } = await import('../src/shared/config.mjs');
const { getDb } = await import('../src/shared/db.mjs');
const slackFiles = await import('../src/shared/slack-files.mjs');
const { formatMessagesMarkdown } = await import('../src/server/state.mjs');
const { buildIdentityWakeupPrompt } = await import('../src/shared/wakeup-matcher.mjs');
const { server } = await import('../src/server/context.mjs');
await import('../src/server/tools/files.mjs');

// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
const PDF = Buffer.from('%PDF-1.4\n%fake\n');
const TEXT = Buffer.from('line one\nline two\n');
const FILE_HOST = 'https://files.slack.com/files-pri/T1-';

const SLACK_FILES = {
  F0IMG1: {
    id: 'F0IMG1', name: 'shot.png', mimetype: 'image/png', filetype: 'png', size: PNG.length, mode: 'hosted',
    original_w: 1600, original_h: 900, permalink: 'https://acme.slack.com/files/U9/F0IMG1/shot.png',
    url_private_download: `${FILE_HOST}F0IMG1/download/shot.png`,
    thumb_360: `${FILE_HOST}F0IMG1/shot_360.png`, thumb_360_w: 360, thumb_360_h: 203,
  },
  F0TXT1: {
    id: 'F0TXT1', name: 'notes.txt', mimetype: 'text/plain', filetype: 'text', size: TEXT.length, mode: 'hosted',
    permalink: 'https://acme.slack.com/files/U9/F0TXT1/notes.txt',
    url_private_download: `${FILE_HOST}F0TXT1/download/notes.txt`,
  },
  F0PDF1: {
    id: 'F0PDF1', name: 'report.pdf', mimetype: 'application/pdf', filetype: 'pdf', size: PDF.length, mode: 'hosted',
    permalink: 'https://acme.slack.com/files/U9/F0PDF1/report.pdf',
    url_private_download: `${FILE_HOST}F0PDF1/download/report.pdf`,
  },
  F0BIG1: {
    id: 'F0BIG1', name: 'movie.mp4', mimetype: 'video/mp4', filetype: 'mp4', size: 50 * 1024 * 1024, mode: 'hosted',
    url_private_download: `${FILE_HOST}F0BIG1/download/movie.mp4`,
  },
};
const DOWNLOADS = {
  [`${FILE_HOST}F0IMG1/download/shot.png`]: [PNG, 'image/png'],
  [`${FILE_HOST}F0IMG1/shot_360.png`]: [PNG, 'image/png'],
  [`${FILE_HOST}F0TXT1/download/notes.txt`]: [TEXT, 'text/plain'],
  [`${FILE_HOST}F0PDF1/download/report.pdf`]: [PDF, 'application/pdf'],
};

const fetched = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const auth = init.headers?.Authorization || '';
  fetched.push({ url, auth });
  if (url.startsWith('https://slack.com/api/files.info')) {
    const fileId = new URL(url).searchParams.get('file');
    // The scope-less token is the one authorized before files:read existed.
    if (auth === 'Bearer xoxp-no-files') return Response.json({ ok: false, error: 'missing_scope' });
    const file = SLACK_FILES[fileId];
    return Response.json(file ? { ok: true, file } : { ok: false, error: 'file_not_found' });
  }
  const hit = DOWNLOADS[url];
  if (hit) return new Response(hit[0], { status: 200, headers: { 'Content-Type': hit[1] } });
  throw new Error(`Unexpected fetch in files test: ${url}`);
};

upsertIdentityConfig({ id: 'user-files', kind: 'user', name: 'alice', userId: 'U1', accessToken: 'xoxp-files' });
upsertIdentityConfig({ id: 'user-old', kind: 'user', name: 'olduser', userId: 'U2', accessToken: 'xoxp-no-files' });

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
const client = new Client({ name: 'files-test', version: '1.0.0' });
await client.connect(clientSide);

const call = (name, args) => client.callTool({ name, arguments: args });
const textOf = (res) => res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const savedPath = (res) => textOf(res).match(/^saved to: (.+)$/m)?.[1];

test.after(async () => {
  globalThis.fetch = origFetch;
  await client.close();
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('a cached message lists its files, in the panel payload, the model text and a wakeup', () => {
  const db = getDb();
  const raw = {
    ts: '1700000002.000100',
    user: 'U9',
    text: '',
    files: [SLACK_FILES.F0IMG1, { id: 'F0GONE1', name: 'old.png', mimetype: 'image/png', mode: 'hidden_by_limit' }],
  };
  db.upsertMessages([
    {
      channel_id: 'C1', ts: raw.ts, user_id: 'U9', user_name: 'bob',
      text: '[File: shot.png] [File: old.png]', source: 'poll', raw_json: JSON.stringify(raw),
    },
    { channel_id: 'C1', ts: '1700000003.000100', user_id: 'U9', user_name: 'bob', text: 'no files here', source: 'poll' },
  ]);

  const [withFiles, plain] = db.listMessages('C1');
  assert.deepEqual(withFiles.files, [
    {
      id: 'F0IMG1', name: 'shot.png', mimetype: 'image/png', filetype: 'png', size: PNG.length,
      permalink: 'https://acme.slack.com/files/U9/F0IMG1/shot.png', is_image: true, width: 1600, height: 900,
    },
    { id: 'F0GONE1', name: 'old.png', mimetype: 'image/png', filetype: '', size: 0, permalink: '', is_image: true, unavailable: 'hidden_by_limit' },
  ]);
  assert.equal(plain.files, undefined);
  assert.equal(db.findCachedFile('F0IMG1')?.ts, raw.ts);
  assert.equal(db.findCachedFile('F0NOPE'), null);

  // The model reads the files, by ID, in place of the placeholder text.
  const markdown = formatMessagesMarkdown({ id: 'C1', name: 'general' }, [withFiles]);
  assert.ok(markdown.includes(
    `bob: [files: shot.png (image/png, ${PNG.length} B, file_id=F0IMG1); old.png (image/png, 0 B, file_id=F0GONE1, unavailable: hidden_by_limit)] (ts=`
  ));
  assert.doesNotMatch(markdown, /\[File:/);

  const prompt = buildIdentityWakeupPrompt({ id: 'user-files', name: 'alice' }, withFiles, { id: 'C1', name: 'general' }, 'mention');
  assert.ok(prompt.includes(`\n附件：shot.png (image/png, ${PNG.length} B, file_id=F0IMG1)；old.png`));
  assert.doesNotMatch(prompt, /\[File:/);
  assert.match(prompt, /ref: identity=user-files channel=C1 ts=1700000002\.000100$/);
});

test('slack_read_file returns an image inline and keeps a private local copy', async () => {
  const res = await call('slack_read_file', { identityId: 'user-files', fileId: 'F0IMG1' });
  assert.equal(res.isError, undefined);
  const image = res.content.find((c) => c.type === 'image');
  assert.deepEqual(image, { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
  const saved = savedPath(res);
  assert.equal(saved, path.join(tmpData, 'files', 'user-files', 'F0IMG1', 'shot.png'));
  assert.deepEqual(fs.readFileSync(saved), PNG);
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  // The download carries the identity's own token.
  assert.ok(fetched.some((f) => f.url.endsWith('/download/shot.png') && f.auth === 'Bearer xoxp-files'));

  // A second read checks access with files.info and skips the download.
  const before = fetched.length;
  await call('slack_read_file', { identityId: 'user-files', fileId: 'F0IMG1' });
  assert.deepEqual(fetched.slice(before).map((f) => new URL(f.url).pathname), ['/api/files.info']);
});

test('slack_read_file returns text inline, and any other file as a saved path', async () => {
  const text = await call('slack_read_file', { identityId: 'user-files', fileId: 'F0TXT1' });
  assert.match(textOf(text), /line one\nline two/);
  // Claude Code would show the model structuredContent in place of this text.
  assert.equal(text.structuredContent, undefined);

  const pdf = await call('slack_read_file', { identityId: 'user-files', fileId: 'F0PDF1' });
  assert.equal(pdf.content.length, 1);
  assert.match(textOf(pdf), /report\.pdf \(application\/pdf, .*file_id=F0PDF1\)/);
  assert.match(textOf(pdf), /saved to: .*F0PDF1/);
  assert.deepEqual(fs.readFileSync(savedPath(pdf)), PDF);

  const big = await call('slack_read_file', { identityId: 'user-files', fileId: 'F0BIG1' });
  assert.match(textOf(big), /over 10 MB and was not downloaded/);
  assert.ok(!fetched.some((f) => f.url.includes('movie.mp4')));
});

test('slack_read_file without files:read says how to authorize again; a bad ID is refused', async () => {
  const res = await call('slack_read_file', { identityId: 'user-old', fileId: 'F0IMG1' });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /还没有 files:read 权限/);
  assert.match(textOf(res), /给身份「olduser」点「重新授权」/);
  // The cached message still gives the person a link to open it in Slack.
  assert.match(textOf(res), /https:\/\/acme\.slack\.com\/files\/U9\/F0IMG1\/shot\.png/);

  const bad = await call('slack_read_file', { identityId: 'user-files', fileId: '../etc/passwd' });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /无效的文件 ID/);
});

test('app_get_file_preview sends a thumbnail, or says the scope is missing', async () => {
  const res = await call('app_get_file_preview', { identityId: 'user-files', fileId: 'F0IMG1' });
  assert.deepEqual(res.structuredContent.filePreview, { fileId: 'F0IMG1', mimetype: 'image/png', data: PNG.toString('base64') });
  assert.ok(fetched.some((f) => f.url.endsWith('shot_360.png')));
  assert.ok(fs.existsSync(path.join(tmpData, 'files', 'user-files', 'F0IMG1', 'thumb360-shot.png')));

  const none = await call('app_get_file_preview', { identityId: 'user-files', fileId: 'F0PDF1' });
  assert.equal(none.structuredContent.filePreview, null);

  const old = await call('app_get_file_preview', { identityId: 'user-old', fileId: 'F0IMG1' });
  assert.deepEqual(old.structuredContent, { filePreview: null, missingScope: true });
});

test('summaries name why Slack will not serve a file, and the best thumbnail for a width', () => {
  assert.equal(slackFiles.summarizeFile({ id: 'F1', name: 'a', mode: 'tombstone' }).unavailable, 'deleted');
  assert.equal(slackFiles.summarizeFile({ id: 'F1', name: 'a', is_external: true }).unavailable, 'external');
  assert.equal(slackFiles.summarizeFile({ id: 'F1', name: 'a', file_access: 'check_file_info' }).unavailable, 'check_file_info');
  assert.equal(slackFiles.summarizeFile({ name: 'no id' }), null);
  assert.deepEqual(slackFiles.filesFromRawJson('not json'), []);
  assert.equal(slackFiles.formatFileSize(1536), '2 KB');
  assert.equal(slackFiles.formatFileSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(slackFiles.sniffImageType(PNG), 'image/png');
  assert.equal(slackFiles.sniffImageType(PDF), '');
  assert.equal(slackFiles.isFilePlaceholder('[File: a.png]', [{ id: 'F1' }]), true);
  assert.equal(slackFiles.isFilePlaceholder('look [File: a.png]', [{ id: 'F1' }]), false);
  assert.equal(slackFiles.isFilePlaceholder('[File: a.png]', []), false);
});

test('a factory Bot made before the file and leave scopes gets them in its app before it is authorized again', async () => {
  const { BOT_OAUTH_SCOPES, createSlackApp, ensureBotAppScopes } = await import('../src/shared/oauth.mjs');
  const { saveAppFactoryConfig } = await import('../src/shared/config.mjs');
  const db = getDb();
  const later = ['channels:manage', 'files:read', 'files:write', 'groups:write'];
  const earlier = BOT_OAUTH_SCOPES.filter((s) => !later.includes(s));
  const unused = async () => {
    throw new Error('no Slack call expected');
  };
  // With no factory to change the app, the scopes such a Bot was made with.
  for (const appId of ['A1', '']) {
    const { scopes, problem } = await ensureBotAppScopes(db, appId, { fetchFn: unused });
    assert.deepEqual(scopes, earlier);
    assert.notEqual(problem, '');
  }

  saveAppFactoryConfig({ configToken: 'xoxe.xoxp-factory' });
  const manifests = {
    A1: { display_information: { name: 'PM' }, oauth_config: { scopes: { bot: [...earlier] } } },
    A2: { display_information: { name: 'QA' }, oauth_config: { scopes: { bot: [...BOT_OAUTH_SCOPES] } } },
  };
  const calls = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([new URL(url).pathname, body.app_id, init.headers.Authorization]);
    if (url.endsWith('/apps.manifest.export')) return Response.json({ ok: true, manifest: structuredClone(manifests[body.app_id]) });
    if (url.endsWith('/apps.manifest.update')) {
      manifests[body.app_id] = JSON.parse(body.manifest);
      return Response.json({ ok: true, app_id: body.app_id, permissions_updated: true });
    }
    throw new Error(`Unexpected factory call ${url}`);
  };

  const all = { scopes: BOT_OAUTH_SCOPES, problem: '' };
  assert.deepEqual(await ensureBotAppScopes(db, 'A1', { fetchFn }), all);
  assert.deepEqual(calls, [
    ['/api/apps.manifest.export', 'A1', 'Bearer xoxe.xoxp-factory'],
    ['/api/apps.manifest.update', 'A1', 'Bearer xoxe.xoxp-factory'],
  ]);
  assert.deepEqual(manifests.A1.oauth_config.scopes.bot, [...earlier, ...later]);
  assert.equal(manifests.A1.display_information.name, 'PM');

  // An app that has every scope is left alone.
  calls.length = 0;
  assert.deepEqual(await ensureBotAppScopes(db, 'A2', { fetchFn }), all);
  assert.deepEqual(calls.map((c) => c[0]), ['/api/apps.manifest.export']);

  // A connection that breaks once is tried again.
  manifests.A3 = { oauth_config: { scopes: { bot: [...earlier] } } };
  let breaks = 1;
  const broken = async (url, init) => {
    if (url.endsWith('/apps.manifest.update') && breaks-- > 0) throw new TypeError('fetch failed');
    return fetchFn(url, init);
  };
  assert.deepEqual(await ensureBotAppScopes(db, 'A3', { fetchFn: broken }), all);
  assert.deepEqual(manifests.A3.oauth_config.scopes.bot, [...earlier, ...later]);

  // One that stays broken, or a busy Slack, stops the person before the browser
  // opens: authorizing now would leave the scopes out.
  let tries = 0;
  const offline = async () => {
    tries += 1;
    throw new TypeError('fetch failed');
  };
  await assert.rejects(ensureBotAppScopes(db, 'A4', { fetchFn: offline }), /再点一次「重新授权」/);
  assert.equal(tries, 3);
  // Creating an app is not tried again: it may exist already.
  tries = 0;
  await assert.rejects(createSlackApp(db, {}, { fetchFn: offline }), /fetch failed/);
  assert.equal(tries, 1);
  const busy = async () => Response.json({ ok: false, error: 'ratelimited' });
  await assert.rejects(ensureBotAppScopes(db, 'A4', { fetchFn: busy }), /过一分钟/);

  // When Slack refuses the change, authorizing still asks only for what the app
  // has, and the person hears why.
  const refusing = async (url) =>
    url.endsWith('/apps.manifest.export')
      ? Response.json({ ok: true, manifest: { oauth_config: { scopes: { bot: [...earlier] } } } })
      : Response.json({ ok: false, error: 'invalid_manifest' });
  const refused = await ensureBotAppScopes(db, 'A4', { fetchFn: refusing });
  assert.deepEqual(refused.scopes, earlier);
  assert.match(refused.problem, /invalid_manifest/);
});
