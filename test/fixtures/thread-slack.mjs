// Loaded only into isolated test processes. No Slack requests leave the process.
import fs from 'node:fs';
import path from 'node:path';

const directory = process.env.SLACK_SIDEBAR_DATA_DIR;
if (!directory || !fs.existsSync(path.join(directory, 'mock-slack'))) throw new Error('Missing test profile');
// The file each Bot's channel history carries, a text file only that Bot reads.
const fileOf = (name) => ({
  id: 'F' + name.toUpperCase() + '1', name: 'notes.txt', mimetype: 'text/plain', filetype: 'text', size: 10,
  mode: 'hosted', permalink: 'https://mock.slack.com/files/' + name + '/notes.txt',
  url_private_download: 'https://files.slack.com/files-pri/TTEST-' + name + '/notes.txt',
});

globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.hostname === 'files.slack.com') {
    if (url.pathname !== '/files-pri/TTEST-' + options.headers.Authorization?.split('xoxb-test-')[1] + '/notes.txt') {
      throw new Error('Unexpected file download ' + url);
    }
    return new Response('Local file', { headers: { 'Content-Type': 'text/plain' } });
  }
  const method = url.pathname.split('/').pop();
  const name = options.headers.Authorization?.split('xoxb-test-')[1];
  const ok = (data) => Response.json({ ok: true, ...data });
  switch (method) {
    case 'apps.manifest.create': {
      const bot = JSON.parse(JSON.parse(options.body).manifest).display_information.name;
      fs.appendFileSync(path.join(directory, 'created'), bot + '\n');
      return ok({ app_id: 'A' + bot, credentials: { client_id: bot, client_secret: 'test-secret' } });
    }
    case 'oauth.v2.access': {
      const params = new URLSearchParams(options.body);
      const bot = params.get('client_id');
      if (params.get('code') !== 'code-' + bot) return Response.json({ ok: false, error: 'invalid_code' });
      return ok({ app_id: 'A' + bot, bot_user_id: 'U' + bot, access_token: 'xoxb-test-' + bot,
        team: { id: 'TTEST', name: 'Mock' } });
    }
    case 'auth.test':
      return ok({ user_id: 'U' + name, bot_id: 'B' + name, user: name, team_id: 'TTEST', team: 'Mock' });
    case 'users.list':
      return ok({ members: [] });
    case 'users.conversations':
      if (url.searchParams.get('types') !== 'public_channel,private_channel') {
        throw new Error('Bot requested unsupported conversations');
      }
      return ok({ channels: [
        { id: 'C' + name, name, is_member: true },
        { id: 'D' + name, is_im: true, user: 'UOTHER' },
        { id: 'G' + name, is_mpim: true, is_private: true },
      ] });
    case 'conversations.history': {
      const file = path.join(directory, 'history-' + name);
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      return ok({ messages: text ? [{ type: 'message', ts: '1790000000.000001', user: 'UOTHER', text, files: [fileOf(name)] }] : [] });
    }
    case 'files.info': {
      const file = fileOf(name);
      if (url.searchParams.get('file') !== file.id) return Response.json({ ok: false, error: 'file_not_found' });
      return ok({ file });
    }
    case 'chat.postMessage': {
      const reply = JSON.parse(options.body);
      if (reply.channel !== 'C' + name || reply.thread_ts !== '1790000000.000001' ||
          !reply.text.includes('> Local fixture')) throw new Error('Unexpected mock reply');
      return ok({ ts: '1790000001.000002', message: reply });
    }
    case 'chat.delete': {
      const { channel, ts } = JSON.parse(options.body);
      if (channel !== 'C' + name || ts !== '1790000001.000002') throw new Error('Unexpected mock recall');
      return ok({ channel, ts });
    }
    default:
      throw new Error('Unexpected call to ' + method);
  }
};
