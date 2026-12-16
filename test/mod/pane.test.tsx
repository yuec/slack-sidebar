// Tests of the Claude Code native pane (plugins/claude/slack-sidebar/hooks/pane.tsx).
// They run in Claude Code's own mod test runner: `npm run test:mod` lays the
// plugin and this folder out as a mod and runs `claude plugin test` on it.
// The MCP server is a stand-in (fakeServer) on the pane's child process pipes.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const OPEN_TOOL = 'mcp__plugin_slack-sidebar_slack-sidebar__open_slack_sidebar'
const PANE = {
  plugin: 'slack-sidebar',
  component: 'Pane',
  requestId: 'slack',
  props: {
    title: 'Slack Sidebar App',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

type Call = { name: string; args: Record<string, any> }

// A 1x1 PNG, as app_get_file_preview sends a thumbnail.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const FILES_TS = '1700000002.000100'

// A stand-in for src/server/mcp-server.mjs on the child's pipes.
const ALLOW_URL = 'https://slack.com/oauth/v2/authorize?client_id=1.2'

function fakeServer(on: On, opts: { wakeups?: any[]; clipboard?: string; factory?: boolean; pool?: any[]; boundAtStart?: boolean; twoChannels?: boolean; files?: 'ok' | 'missing_scope'; botActive?: boolean; leave?: 'ok' | 'missing_scope'; tokenBot?: boolean; oauthNote?: string } = {}) {
  const calls: Call[] = []
  const prompts: string[] = []
  const queue: string[] = []
  let wake: (() => void) | null = null
  let isClosed = false
  let bound: any = null
  let wakeups = opts.wakeups ?? []
  const alice = { id: 'U1', kind: 'user', name: 'alice', teamName: 'Acme' }
  const pmBot: any = { id: 'bot-pm', kind: 'bot', name: 'PM', hasClientCredentials: true }
  // A Bot added by its token, which lacks two things until the app is installed again.
  if (opts.tokenBot) {
    pmBot.hasClientCredentials = false
    pmBot.scopeGap = { missing: ['files:read', 'groups:write'], uses: ['读取图片和文件', '退出频道'], step: 'found', note: '', pageUrl: '' }
  }
  let pool: any[] = opts.pool ?? [alice]
  let factory = Boolean(opts.factory)
  let pollSec = 3
  let opens = 0
  let closes = 0
  let oauthDone = false
  const runs: string[][] = []
  const savedTokens: string[] = []
  // bound is declared above; a session that starts bound
  const factorySummary = () => ({ configured: factory, refreshTokenMasked: factory ? 'xoxe-1-****' : '', authNotice: null })
  const messages: any[] = [
    { channel_id: 'C1', ts: '1700000000.000100', user_id: 'U9', user_name: 'bob', text: 'hello <@U1>', reply_count: 2 },
  ]
  if (opts.files) {
    // A screenshot and a PDF with no words: the cache's text is the placeholder.
    messages.push({
      channel_id: 'C1',
      ts: FILES_TS,
      user_id: 'U9',
      user_name: 'bob',
      text: '[File: shot.png] [File: report.pdf]',
      files: [
        { id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 366587, is_image: true, width: 1600, height: 900, permalink: 'https://acme.slack.com/files/U9/F1/shot.png' },
        { id: 'F2', name: 'report.pdf', mimetype: 'application/pdf', size: 1258291, is_image: false, permalink: 'https://acme.slack.com/files/U9/F2/report.pdf' },
      ],
    })
  }
  const thread: any[] = [
    messages[0],
    { channel_id: 'C1', ts: '1700000001.000100', thread_ts: '1700000000.000100', user_id: 'U9', user_name: 'bob', text: 'in thread' },
    { channel_id: 'C1', ts: '1700000003.000100', thread_ts: '1700000000.000100', user_id: 'U9', user_name: 'bob', text: 'second reply' },
  ]
  const channels = [{ id: 'C1', name: 'general', kind: 'public', unread_count: 0 }]
  if (opts.boundAtStart) bound = alice
  // A Bot already in its channels.
  if (opts.botActive) bound = pmBot
  if (opts.twoChannels) (channels as any[]).push({ id: 'C2', name: 'random', kind: 'public', unread_count: 3 })
  let seq = 1

  const active = () => ({
    stage: 'active',
    boundIdentity: bound,
    identities: [alice],
    channels,
    activeView: { channelId: 'C1', threadTs: null },
    messages,
    users: [{ id: 'U1', name: 'alice' }],
    seq,
  })

  const answer = (name: string, args: Record<string, any>): any => {
    switch (name) {
      case 'app_get_bootstrap':
        if (bound?.kind === 'bot' && !opts.botActive) {
          return { stage: 'wait_channel', boundIdentity: bound, identities: pool, channels: [], seq, appFactory: factorySummary() }
        }
        return bound
          ? active()
          : { stage: 'unbound', boundIdentity: null, identities: pool, channels: [], seq, oauthStatus: { status: 'idle' }, appFactory: factorySummary() }
      case 'app_save_app_factory':
        if (args.clear) factory = false
        else {
          savedTokens.push(String(args.configRefreshToken || args.configToken))
          factory = true
        }
        return { appFactory: factorySummary(), seq }
      case 'app_check_bot_scopes':
        return { boundIdentity: { ...pmBot } }
      case 'app_prepare_bot_scopes':
        pmBot.scopeGap = args.byHand
          ? { ...pmBot.scopeGap, step: 'reinstall', pageUrl: 'https://api.slack.com/apps/A1/oauth' }
          : factory
            ? { ...pmBot.scopeGap, step: 'allow', pageUrl: ALLOW_URL }
            : { ...pmBot.scopeGap, step: 'token', note: '补上权限要先保存一个 Slack 配置令牌。', pageUrl: '' }
        return { boundIdentity: { ...pmBot } }
      case 'app_add_bot_token':
        savedTokens.push(String(args.botToken))
        if (args.existingIdentityId) {
          pmBot.scopeGap = null
          return { ...active(), boundIdentity: { ...pmBot } }
        }
        bound = pmBot
        pool = [...pool, pmBot]
        return { boundIdentity: pmBot, identities: pool, stage: 'wait_channel', channels: [] }
      case 'app_create_bot_via_factory':
        if (!args.allowDuplicate && pool.some((i) => i.kind === 'bot' && i.name.toLowerCase() === String(args.name).toLowerCase())) {
          return { duplicate: true, existingIdentity: pmBot, identities: pool, seq }
        }
        return { oauthStatus: { status: 'waiting', authorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=bot-app' }, seq }
      case 'app_reauth_identity_oauth':
        return { oauthStatus: { status: 'waiting', authorizeUrl: 'https://slack.com/oauth/v2/authorize?client_id=reauth' } }
      case 'app_list_public_channels':
        return { publicChannels: [{ id: 'C1', name: 'general', isMember: false }, { id: 'C2', name: 'random', isMember: true }] }
      case 'app_join_public_channel':
        bound = alice.kind === 'user' && bound ? bound : bound
        return { joined: true, joinedChannelId: args.channelId, ...active(), stage: 'active', boundIdentity: bound }
      case 'app_leave_channel': {
        if (opts.leave === 'missing_scope') {
          return { left: false, missingScope: true, apiError: '当前身份缺少退出频道的权限' }
        }
        const at = channels.findIndex((c) => c.id === args.channelId)
        if (at >= 0) channels.splice(at, 1)
        seq += 1
        return {
          left: true,
          ...active(),
          stage: channels.length ? 'active' : 'wait_channel',
          activeView: { channelId: channels[0]?.id ?? null, threadTs: null },
        }
      }
      case 'app_bind_pane_identity':
        bound = alice
        return { bound: true, ...active() }
      case 'app_select_view':
        return args.threadTs
          ? { activeView: { channelId: args.channelId, threadTs: args.threadTs }, threadMessages: thread }
          : { activeView: { channelId: args.channelId, threadTs: null }, messages }
      case 'app_sync_thread':
        return { threadMessages: thread }
      case 'app_toggle_mute_channel':
      case 'app_toggle_watch_channel': {
        const c: any = channels.find((ch) => ch.id === args.channelId)
        if (c && 'muted' in args) c.muted = args.muted
        if (c && 'watched' in args) c.watched = args.watched
        return { channels, seq }
      }
      case 'app_save_identity_settings':
        if (args.pollIntervalSec !== undefined) pollSec = args.pollIntervalSec
        bound = {
          ...bound,
          ...(args.aliases !== undefined ? { aliases: String(args.aliases).split(',').map((t) => t.trim()).filter(Boolean) } : {}),
          ...(args.listenScope ? { listenScope: args.listenScope } : {}),
          ...(args.wakeup ? { wakeup: { ...args.wakeup, triggerKeywords: String(args.wakeup.triggerKeywords || '').split(',').map((t) => t.trim()).filter(Boolean) } } : {}),
        }
        return { ...active(), config: { pollIntervalSec: pollSec } }
      case 'app_unbind_pane_identity':
        bound = null
        return { stage: 'unbound', boundIdentity: null, identities: pool, channels: [], seq }
      case 'app_send_message': {
        const posted = { channel_id: args.channelId, ts: '1700000009.000100', user_id: 'U1', user_name: 'alice', text: args.text }
        if (args.threadTs) thread.push(posted)
        else messages.push(posted)
        seq += 1
        return args.threadTs ? { threadMessages: thread, seq } : { messages, seq }
      }
      case 'app_poll_updates': {
        const pending = wakeups
        wakeups = []
        return { seq, pendingWakeups: pending }
      }
      case 'app_claim_inbox_wakeup':
        return { claimed: true }
      case 'app_finish_inbox_wakeup':
        return { ok: true }
      case 'app_start_user_oauth':
        return { oauthStatus: { status: 'waiting', authorizeUrl: 'https://slack.com/oauth/v2/authorize?x=1' } }
      case 'app_get_oauth_status':
        if (oauthDone) {
          bound = pmBot
          if (!pool.includes(pmBot)) pool = [...pool, pmBot]
          return { oauthStatus: { status: 'succeeded', note: opts.oauthNote }, boundIdentity: pmBot }
        }
        return { oauthStatus: { status: 'waiting', authorizeUrl: 'https://slack.com/oauth/v2/authorize?x=1' } }
      case 'app_open_external_url':
        return { opened: true }
      case 'app_get_file_preview':
        return opts.files === 'missing_scope' && (!opts.tokenBot || pmBot.scopeGap)
          ? { filePreview: null, missingScope: true }
          : { filePreview: { fileId: args.fileId, mimetype: 'image/png', data: PNG } }
      default:
        return {}
    }
  }

  on('session.machine', () => ({ value: { sysname: 'Darwin', release: '24.1.0', machine: 'arm64', packageManagers: [], runtimes: [] } as any }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: (opts.clipboard ?? '') + '\n', stderr: '' } as any }
  })
  on('process.hookEnv', () => ({
    value: { CLAUDE_CODE_SESSION_ID: 'sess-1', CLAUDE_PLUGIN_ROOT: '/plugin' },
  }))
  on('process.open', (_, e) => {
    expect(e.argv).toEqual(['node', '/plugin/src/server/mcp-server.mjs'])
    expect(e.env).toMatchObject({ SLACK_SIDEBAR_HOST: 'claude-code', SLACK_SIDEBAR_POLL_MODE: 'disabled' })
    opens += 1
    isClosed = false
    queue.length = 0
    return { value: { pid: 42 } }
  })
  on('process.send', (_, e) => {
    for (const line of e.text.split('\n')) {
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (typeof msg.id !== 'number') continue
      let result: any = {}
      if (msg.method === 'tools/call') {
        calls.push({ name: msg.params.name, args: msg.params.arguments })
        result = { content: [], structuredContent: answer(msg.params.name, msg.params.arguments) }
      }
      queue.push(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
    }
    wake?.()
    return { value: undefined }
  })
  on('process.read', async () => {
    while (queue.length === 0 && !isClosed) {
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
    if (queue.length === 0) return { value: { exit: { code: 0, stdout: '', stderr: '' } as any } }
    return { value: { stream: 'stdout', text: queue.shift() as string } }
  })
  on('process.close', () => {
    closes += 1
    isClosed = true
    wake?.()
    return { value: undefined }
  })
  const uiOpens: any[] = []
  on('ui.open', (_, e) => {
    uiOpens.push(e)
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [] }))
  const uiScrolls: any[] = []
  on('ui.scroll', (_, e) => {
    uiScrolls.push(e)
    return { value: {} as any }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  return {
    calls,
    prompts,
    names: () => calls.map((c) => c.name),
    runs,
    savedTokens,
    counts: () => ({ opens, closes }),
    uiOpens,
    uiScrolls,
    finishOAuth: () => {
      oauthDone = true
    },
    grantScopes: () => {
      pmBot.scopeGap = null
    },
    close: () => {
      isClosed = true
      wake?.()
    },
  }
}

test('bind an identity, read a channel, open a thread and reply', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /还没有绑定/ }))?.text).toBe('这个对话还没有绑定 Slack 身份。')
  expect(server.calls[0]).toEqual({ name: 'app_get_bootstrap', args: { paneId: 'claude-code:sess-1', refresh: false } })

  await ui.press({ key: 'bind-U1' })
  expect(server.names()).toContain('app_bind_pane_identity')
  // Binding goes to step 3 first: the channel opens once it is picked.
  expect((await ui.find({ type: 'Text', text: /^3\. / }))?.text).toBe('3. 选择频道')
  expect(await ui.find({ type: 'Text', text: /hello/ })).toBeUndefined()
  await ui.press({ key: 'open-C1' })
  expect(server.calls.at(-1)).toMatchObject({ name: 'app_select_view', args: { channelId: 'C1', threadTs: null } })
  expect((await ui.find({ type: 'Text', text: /hello/ }))?.text).toBe('hello @alice')

  await ui.press({ key: 'thread-1700000000.000100' })
  expect((await ui.find({ type: 'Text', text: /in thread/ }))?.text).toBe('in thread')
  expect(server.names()).toContain('app_sync_thread')

  await ui.input({ key: 'reply-0', text: '  ok  ' })
  const sent = server.calls.find((c) => c.name === 'app_send_message')
  expect(sent?.args).toMatchObject({ paneId: 'claude-code:sess-1', identityId: 'U1', channelId: 'C1', text: 'ok', threadTs: '1700000000.000100' })
  expect(await ui.find({ key: 'reply-1' })).toBeDefined()

  await ui.press({ key: 'back' })
  expect(await ui.find({ type: 'Text', text: /in thread/ })).toBeUndefined()

  await ui.unmount()
  server.close()
})

test('login opens the authorize page through the server, in the system browser', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'login' })
  const opened = server.calls.find((c) => c.name === 'app_open_external_url')
  expect(opened?.args).toEqual({ url: 'https://slack.com/oauth/v2/authorize?x=1' })
  expect(await ui.find({ key: 'reopen' })).toBeDefined()
  expect(await ui.find({ key: 'cancel' })).toBeDefined()

  await ui.unmount()
  server.close()
})

test('a pending wakeup for the bound identity is submitted as a prompt', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, {
    wakeups: [{ id: 'w1', identityId: 'U1', channelId: 'C1', ts: '1', prompt: '[Slack -> @alice] hi' }],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'bind-U1' })
  await clock.advance(3_000)
  await clock.settle()

  expect(server.prompts).toEqual(['[Slack -> @alice] hi'])
  const finish = server.calls.find((c) => c.name === 'app_finish_inbox_wakeup')
  expect(finish?.args).toMatchObject({ inboxId: 'w1', status: 'sent' })

  await ui.unmount()
  server.close()
})

test('the unbound pane draws on the terminal too', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'login' })).toBeDefined()
  await ui.unmount()
  server.close()
})

async function openUnbound($: any, on: On, opts: Parameters<typeof fakeServer>[1] = {}) {
  const clock = mock.clock(on)
  const server = fakeServer(on, opts)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  return { clock, server, ui }
}

test('the factory token comes from the clipboard and is never drawn', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { clipboard: 'xoxe-1-SECRET' })
  await ui.press({ key: 'factory-open' })
  expect(server.calls.find((c) => c.name === 'app_open_external_url')?.args).toEqual({ url: 'https://api.slack.com/apps' })

  await ui.press({ key: 'factory-paste' })
  expect(server.runs).toEqual([['pbpaste']])
  expect(server.calls.find((c) => c.name === 'app_save_app_factory')?.args).toEqual({ configRefreshToken: 'xoxe-1-SECRET' })
  expect(await ui.find({ type: 'Text', text: /SECRET/ })).toBeUndefined()
  expect(await ui.find({ key: 'bot-name-0' })).toBeDefined()

  await ui.unmount()
  server.close()
})

test('a clipboard that holds no Slack token is refused without showing it', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { clipboard: 'my diary' })
  await ui.press({ key: 'factory-paste' })
  expect(server.names()).not.toContain('app_save_app_factory')
  expect((await ui.find({ type: 'Text', text: /不是 Slack 令牌/ }))?.text).toContain('xoxe-1-')
  expect(await ui.find({ type: 'Text', text: /diary/ })).toBeUndefined()
  await ui.unmount()
  server.close()
})

test('a pasted token field is emptied after submit', async ($, on) => {
  const { server, ui } = await openUnbound($, on)
  await ui.input({ key: 'factory-token-0', text: ' xoxe.xoxp-ACCESS ' })
  expect(server.calls.find((c) => c.name === 'app_save_app_factory')?.args).toEqual({ configToken: 'xoxe.xoxp-ACCESS' })
  expect(await ui.find({ key: 'factory-token-0' })).toBeUndefined()
  await ui.unmount()
  server.close()
})

test('create a Bot, authorize it in the system browser, then join a channel', async ($, on) => {
  const { clock, server, ui } = await openUnbound($, on, { factory: true })
  // The pool holds an identity, so step 2 starts on import.
  expect(await ui.find({ key: 'bot-name-0' })).toBeUndefined()
  await ui.press({ key: 'mode-create' })
  await ui.input({ key: 'bot-name-0', text: 'Coder' })
  expect(server.calls.find((c) => c.name === 'app_create_bot_via_factory')?.args).toEqual({
    paneId: 'claude-code:sess-1', name: 'Coder', allowDuplicate: false,
  })
  expect(server.calls.filter((c) => c.name === 'app_open_external_url').map((c) => c.args.url)).toContain(
    'https://slack.com/oauth/v2/authorize?client_id=bot-app',
  )
  expect(await ui.find({ key: 'cancel' })).toBeDefined()

  server.finishOAuth()
  await clock.advance(1_500)
  await clock.settle()
  expect((await ui.find({ type: 'Text', text: /已授权并绑定 Bot/ }))?.text).toBe('✓ 已授权并绑定 Bot @PM')
  expect((await ui.find({ type: 'Text', text: /^3\. / }))?.text).toBe('3. 选择频道')
  expect(await ui.find({ key: 'join-C1' })).toBeDefined()
  expect(await ui.find({ key: 'join-C2' })).toBeUndefined()

  await ui.press({ key: 'join-C1' })
  expect(server.calls.find((c) => c.name === 'app_join_public_channel')?.args).toMatchObject({ identityId: 'bot-pm', channelId: 'C1' })
  // One channel: no switch. The channel is the header's title, and the
  // small line says who is reading it.
  expect(await ui.find({ key: 'channel' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /#general/ }))?.text).toBe('#general')
  expect((await ui.find({ type: 'Text', text: /^PM · / }))?.text).toBe('PM · Bot')

  await ui.unmount()
  server.close()
})

test('a duplicate Bot name offers to reuse the one in the pool', async ($, on) => {
  const pm = { id: 'bot-pm', kind: 'bot', name: 'PM', hasClientCredentials: true }
  const { server, ui } = await openUnbound($, on, { factory: true, pool: [pm] })
  await ui.press({ key: 'mode-create' })
  await ui.input({ key: 'bot-name-0', text: 'pm' })
  expect(await ui.find({ key: 'dup-reuse' })).toBeDefined()
  await ui.press({ key: 'dup-create' })
  const creates = server.calls.filter((c) => c.name === 'app_create_bot_via_factory')
  expect(creates.map((c) => c.args.allowDuplicate)).toEqual([false, true])
  await ui.unmount()
  server.close()
})

test('a Bot whose token Slack rejected can be authorized again', async ($, on) => {
  const pm = { id: 'bot-pm', kind: 'bot', name: 'PM', hasClientCredentials: true, authNotice: { message: 'Token 已失效' } }
  const { server, ui } = await openUnbound($, on, { pool: [pm] })
  expect((await ui.find({ type: 'Text', text: /Token 已失效/ }))?.text).toBe('Token 已失效')
  await ui.press({ key: 'reauth-bot-pm' })
  expect(server.calls.find((c) => c.name === 'app_reauth_identity_oauth')?.args).toEqual({ paneId: 'claude-code:sess-1', identityId: 'bot-pm' })
  expect(server.calls.filter((c) => c.name === 'app_open_external_url').map((c) => c.args.url)).toContain(
    'https://slack.com/oauth/v2/authorize?client_id=reauth',
  )
  await ui.unmount()
  server.close()
})

test('authorizing that left new permissions out says so', async ($, on) => {
  const pm = { id: 'bot-pm', kind: 'bot', name: 'PM', hasClientCredentials: true, authNotice: { message: 'Token 已失效' } }
  const { clock, server, ui } = await openUnbound($, on, { pool: [pm], oauthNote: '但是新权限没有加上：保存的 Slack 配置令牌已失效。' })
  await ui.press({ key: 'reauth-bot-pm' })
  server.finishOAuth()
  await clock.advance(1_500)
  await clock.settle()
  expect((await ui.find({ type: 'Text', text: /已授权并绑定 Bot/ }))?.text).toBe(
    '✓ 已授权并绑定 Bot @PM。但是新权限没有加上：保存的 Slack 配置令牌已失效。',
  )
  await ui.unmount()
  server.close()
})

const BAND = {
  plugin: 'slack-sidebar',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 9 },
    view: {},
  },
} as const

test('the band says an unbound session has no identity and opens the pane', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  // Unbound: the status read lets the child go again.
  expect(server.counts()).toEqual({ opens: 1, closes: 1 })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /绑定/ }))?.text).toBe('未绑定身份')
  await band.press({ key: 'slack-pane-open' })
  await clock.settle()
  expect(await band.find({ key: 'slack-pane-hide' })).toBeDefined()
  expect(server.counts().opens).toBe(2)

  await band.unmount()
  server.close()
})

test('the band shows the bound identity from session start, and it stays live when the pane closes', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { boundAtStart: true })
  const closedIds: string[] = []
  on('ui.close', (_, e) => {
    closedIds.push(String(e.id) + ':' + String((e as any).origin))
    return { value: undefined } as any
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /@alice/ }))?.text).toBe('@alice · Acme')
  await clock.advance(3_000)
  expect(server.names()).toContain('app_poll_updates')

  await band.press({ key: 'slack-pane-open' })
  await clock.settle()
  await band.press({ key: 'slack-pane-hide' })
  await clock.settle()
  expect(closedIds).toEqual(['slack:[object Object]'])
  expect(server.counts().closes).toBe(0)
  expect(await band.find({ key: 'slack-pane-open' })).toBeDefined()

  await band.unmount()
  server.close()
})

test('the pane asks for a short seat, and minimized it shows one glance', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { boundAtStart: true })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()
  expect(server.uiOpens.at(-1)).toMatchObject({ id: 'slack', rows: 14 })

  const widget = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, placement: 'widget' } })
  expect((await widget.find({ type: 'Text', text: /@alice/ }))?.text).toBe('Slack · @alice · Acme')
  expect(await widget.find({ type: 'Button' })).toBeUndefined()
  await widget.unmount()
  server.close()
})

test('the desktop draws avatars, one per author run, and icon controls; the terminal draws text', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { boundAtStart: true })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const desk = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The kit has no implementation of $.ui.scroll: the pane catches that, and
  // following the end is checked in the app.
  await clock.advance(200)
  await desk.press({ key: 'thread-1700000000.000100' })
  await clock.settle()
  const tree = JSON.stringify(await desk.drawn())
  // The header is a bar with no avatar. The parent stands apart; bob's two
  // replies, two seconds apart, share one avatar and one name line.
  expect(tree.split('rx=\\"7\\"').length - 1).toBe(2)
  expect(tree).toContain('"backgroundColor":"#8b919a14","borderStyle":"round","borderColor":"#8b919a1f"')
  // Avatars sit at the top of their message; the page reaches the pane's
  // foot, and the reply field is one row, as tall as its send button.
  expect(tree).toContain('"alignItems":"flex-start"')
  // Docked, the page fills the pane's 30 rows less one.
  expect(tree).toContain('"minHeight":29')
  // Messages start at the top; the list takes the room left above the field.
  expect(tree).not.toContain('"justifyContent":"flex-end"')
  // A two-row field: the desktop draws it as wide as the card.
  expect(tree).toContain('"rows":2')
  // The reply field sits in a rounded card as wide as the pane, with a send
  // arrow and a line naming where the message goes.
  expect(tree).toContain('"submitLabel":"↑"')
  expect(tree).toContain('"width":"100%"')
  expect(tree).toContain('["Thread · #general"]')
  expect(tree).toContain('["Enter 发送"]')
  expect(tree.split('["bob"]').length - 1).toBe(2)
  expect(tree).toContain('"borderStyle":"round"')
  expect(tree).toContain('"alt":"关闭 Thread"')
  expect(tree).toContain('["2 条回复"]')
  // The desktop draws no scrolling part: it scrolls the whole pane.
  expect(tree).not.toContain('overflowY')
  expect(tree).toContain('"alt":"刷新"')
  await desk.press({ key: 'back' })
  expect(JSON.stringify(await desk.drawn())).not.toContain('关闭 Thread')
  await desk.unmount()

  // Inline above the prompt the pane keeps to its content.
  const inline = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, placement: 'inline' } })
  expect(JSON.stringify(await inline.drawn())).not.toContain('minHeight')
  await inline.unmount()

  // The terminal scrolls the list alone and keeps the reply field in place.
  const termPane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const termPaneTree = JSON.stringify(await termPane.drawn())
  expect(termPaneTree).toContain('"overflowY":"scroll"')
  expect(termPaneTree).toContain('"submitLabel":"发送"')
  await termPane.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(JSON.stringify(await band.drawn())).toContain('"alt":"收起 Slack 面板"')
  await band.unmount()

  const term = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const termTree = JSON.stringify(await term.drawn())
  expect(termTree).not.toContain('Svg')
  expect(termTree).toContain('"label":"收起"')
  await term.unmount()
  server.close()
})

test('settings: star and mute a channel, switch wakeup rules, save fields, then unbind', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { boundAtStart: true })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'settings' })
  expect(await ui.find({ type: 'Text', text: /^设置$/ })).toBeDefined()

  await ui.press({ key: 'watch-C1' })
  expect(server.calls.at(-1)).toEqual({ name: 'app_toggle_watch_channel', args: { identityId: 'U1', channelId: 'C1', watched: true } })
  expect(JSON.stringify(await ui.drawn())).toContain('"alt":"取消星标 #general"')

  await ui.press({ key: 'mute-C1' })
  expect(server.calls.at(-1)).toEqual({ name: 'app_toggle_mute_channel', args: { identityId: 'U1', channelId: 'C1', muted: true } })
  expect((await ui.find({ type: 'Text', text: /已静音/ }))?.text).toBe('#general（已静音）')

  // One switch sends the whole rule set, so the others keep their values.
  await ui.press({ key: 'wake-enabled' })
  const saved = server.calls.at(-1)
  expect(saved?.name).toBe('app_save_identity_settings')
  expect(saved?.args.wakeup).toMatchObject({ enabled: true, triggerOnMention: true, triggerOnAllMessages: false, maxAutomatedHops: 10 })
  expect(JSON.stringify(await ui.drawn())).toContain('"label":"收到消息时唤醒这个对话：开"')

  await ui.select({ key: 'listen-scope', value: 'active_only' })
  expect(server.calls.at(-1)?.args).toMatchObject({ listenScope: 'active_only' })

  await ui.input({ key: 'set-poll-0', text: '99' })
  expect((await ui.find({ type: 'Text', text: /请输入/ }))?.text).toBe('⚠ 请输入 3 到 60 之间的整数。')
  await ui.input({ key: 'set-poll-0', text: '10' })
  expect(server.calls.at(-1)?.args).toMatchObject({ pollIntervalSec: 10 })
  expect(JSON.stringify(await ui.drawn())).toContain('"value":"10"')

  await ui.input({ key: 'set-aliases-0', text: 'pm, 主控' })
  expect(server.calls.at(-1)?.args).toMatchObject({ aliases: 'pm, 主控' })
  expect(JSON.stringify(await ui.drawn())).toContain('"value":"pm, 主控"')

  // The terminal draws the same settings as text controls.
  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const termTree = JSON.stringify(await term.drawn())
  expect(termTree).toContain('"label":"[开] 收到消息时唤醒这个对话"')
  expect(termTree).toContain('"label":"★"')
  expect(termTree).toContain('"label":"已静音"')
  await term.unmount()

  // A permission added later, such as sending files, is granted from here.
  await ui.press({ key: 'set-reauth' })
  expect(server.calls.filter((c) => c.name === 'app_reauth_identity_oauth').at(-1)?.args).toMatchObject({ identityId: 'U1' })

  await ui.press({ key: 'unbind' })
  expect(await ui.find({ key: 'unbind-confirm' })).toBeDefined()
  await ui.press({ key: 'unbind-confirm' })
  expect(server.calls.at(-1)).toEqual({
    name: 'app_unbind_pane_identity',
    args: { paneId: 'claude-code:sess-1', identityId: 'U1', clearBoundConversation: true },
  })
  expect((await ui.find({ type: 'Text', text: /还没有绑定/ }))?.text).toBe('这个对话还没有绑定 Slack 身份。')
  expect(await ui.find({ key: 'settings' })).toBeUndefined()

  await ui.unmount()
  server.close()
})

test('the channel switch sits in the header, and only when there is another channel', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { boundAtStart: true, twoChannels: true })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // With a choice, the switch takes the title's place; the small line still
  // says who is reading.
  expect((await ui.find({ type: 'Text', text: /^alice · / }))?.text).toBe('alice · 真人账号 · Acme')
  const tree = JSON.stringify(await ui.drawn())
  // The switch is in the header bar, before refresh, with the unread count.
  expect(tree).toContain('"label":"#random · 3"')
  expect(tree.indexOf('"key":"channel"')).toBeLessThan(tree.indexOf('"key":"refresh"'))
  await ui.select({ key: 'channel', value: 'C2' })
  expect(server.calls.at(-1)).toMatchObject({ name: 'app_select_view', args: { channelId: 'C2', threadTs: null } })

  await ui.unmount()
  server.close()
})

test('files show as a thumbnail and a chip, and open in the system browser', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { files: 'ok' })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'bind-U1' })
  await ui.press({ key: 'open-C1' })
  await clock.settle()

  // Only the image is asked for, at the pane's width.
  const previews = server.calls.filter((c) => c.name === 'app_get_file_preview')
  expect(previews.map((c) => c.args)).toEqual([{ identityId: 'U1', fileId: 'F1', width: 360 }])
  const image = await ui.find({ type: 'Image' })
  expect(image?.props).toMatchObject({ source: { png: PNG }, columns: 30, rows: 8, alt: '[图片] shot.png · 358 KB' })
  // The placeholder text gives way to the files themselves.
  expect(await ui.find({ type: 'Text', text: /\[File:/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /report\.pdf/ }))?.text).toBe('report.pdf · 1.2 MB')

  await ui.press({ key: 'file-open-' + FILES_TS + '-F2' })
  const opened = server.calls.filter((c) => c.name === 'app_open_external_url').at(-1)
  expect(opened?.args).toEqual({ url: 'https://acme.slack.com/files/U9/F2/report.pdf' })

  await ui.unmount()
  server.close()
})

test('a preview Slack refuses for want of files:read asks, under the message, to authorize again', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { files: 'missing_scope' })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'bind-U1' })
  await ui.press({ key: 'open-C1' })
  await clock.settle()

  expect(await ui.find({ type: 'Image' })).toBeUndefined()
  expect(await ui.find({ key: 'file-open-' + FILES_TS + '-F1' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /预览附件/ }))?.text).toBe('预览附件需要重新授权一次')
  await ui.press({ key: 'file-reauth-' + FILES_TS })
  expect(server.names()).toContain('app_reauth_identity_oauth')

  await ui.unmount()
  server.close()
})

test('the terminal lists files as lines that open in the browser', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { files: 'ok' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'bind-U1' })
  await ui.press({ key: 'open-C1' })
  await clock.settle()

  expect(await ui.find({ type: 'Image' })).toBeUndefined()
  expect((await ui.find({ key: 'file-' + FILES_TS + '-F1' }))?.props.label).toBe('📎 shot.png · 358 KB')
  await ui.press({ key: 'file-' + FILES_TS + '-F2' })
  const opened = server.calls.filter((c) => c.name === 'app_open_external_url').at(-1)
  expect(opened?.args).toEqual({ url: 'https://acme.slack.com/files/U9/F2/report.pdf' })

  await ui.unmount()
  server.close()
})

test('settings: a Bot joins another public channel, and leaves one after confirming', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { botActive: true, twoChannels: true })
  await ui.press({ key: 'settings' })

  await ui.press({ key: 'settings-list-public' })
  expect(server.calls.at(-1)).toEqual({ name: 'app_list_public_channels', args: { identityId: 'bot-pm' } })
  expect(await ui.find({ key: 'settings-join-C1' })).toBeDefined()
  expect(await ui.find({ key: 'settings-join-C2' })).toBeUndefined()
  await ui.press({ key: 'settings-join-C1' })
  expect(server.calls.at(-1)).toMatchObject({ name: 'app_join_public_channel', args: { identityId: 'bot-pm', channelId: 'C1' } })
  expect(await ui.find({ key: 'settings-list-public' })).toBeDefined()

  // The first press asks; nothing leaves until it is confirmed.
  await ui.press({ key: 'leave-C2' })
  expect(server.names()).not.toContain('app_leave_channel')
  expect((await ui.find({ type: 'Text', text: /^退出 #random/ }))?.text).toBe('退出 #random？@PM 会离开这个频道，之后不再收到这里的消息。')
  await ui.press({ key: 'leave-cancel' })
  expect(await ui.find({ key: 'leave-confirm' })).toBeUndefined()

  await ui.press({ key: 'leave-C2' })
  await ui.press({ key: 'leave-confirm' })
  expect(server.calls.at(-1)).toEqual({
    name: 'app_leave_channel',
    args: { paneId: 'claude-code:sess-1', identityId: 'bot-pm', channelId: 'C2' },
  })
  expect((await ui.find({ type: 'Text', text: /已退出/ }))?.text).toBe('✓ 已退出 #random')
  expect(await ui.find({ key: 'leave-C2' })).toBeUndefined()
  expect(await ui.find({ key: 'leave-C1' })).toBeDefined()

  await ui.unmount()
  server.close()
})

test('leaving without the scope offers to authorize again in the system browser', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { botActive: true, leave: 'missing_scope' })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'leave-C1' })
  await ui.press({ key: 'leave-confirm' })
  expect((await ui.find({ type: 'Text', text: /重新授权一次/ }))?.text).toBe('退出频道需要新的权限。重新授权一次，再点退出。')
  expect(await ui.find({ key: 'leave-confirm' })).toBeUndefined()
  await ui.press({ key: 'leave-reauth' })
  expect(server.calls.find((c) => c.name === 'app_reauth_identity_oauth')?.args).toEqual({ paneId: 'claude-code:sess-1', identityId: 'bot-pm' })
  expect(server.calls.filter((c) => c.name === 'app_open_external_url').map((c) => c.args.url)).toContain(
    'https://slack.com/oauth/v2/authorize?client_id=reauth',
  )
  await ui.unmount()
  server.close()
})

test('a person is told to leave a channel in Slack, and gets no public channel list', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { boundAtStart: true })
  await ui.press({ key: 'settings' })
  expect(await ui.find({ key: 'settings-list-public' })).toBeUndefined()
  await ui.press({ key: 'leave-C1' })
  expect((await ui.find({ type: 'Text', text: /^真人账号/ }))?.text).toBe('真人账号要在 Slack 里退出：在 #general 里发送 /leave。')
  expect(await ui.find({ key: 'leave-confirm' })).toBeUndefined()
  await ui.press({ key: 'leave-cancel' })
  expect(await ui.find({ type: 'Text', text: /^真人账号/ })).toBeUndefined()
  expect(server.names()).not.toContain('app_leave_channel')
  await ui.unmount()
  server.close()
})

test('setup shows three steps, and creating waits for step 1', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { pool: [] })
  for (const title of ['1. 授权配置令牌', '2. 新建或导入身份', '3. 选择频道']) {
    expect((await ui.find({ type: 'Text', text: title }))?.text).toBe(title)
  }
  // An empty pool starts on create, which needs the token of step 1.
  expect((await ui.find({ type: 'Text', text: /先完成第 1 步/ }))?.text).toBe('先完成第 1 步授权，才能新建 Bot。')
  await ui.press({ key: 'mode-import' })
  expect(await ui.find({ key: 'import-paste' })).toBeDefined()
  expect(await ui.find({ key: 'login' })).toBeDefined()
  await ui.unmount()
  server.close()
})

test('a Bot Token imported in step 2 goes to step 3 to join a channel, which then opens', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { clipboard: 'xoxb-1-BOT' })
  await ui.press({ key: 'import-paste' })
  expect(server.savedTokens).toEqual(['xoxb-1-BOT'])
  expect(await ui.find({ type: 'Text', text: /BOT/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^3\. / }))?.text).toBe('3. 选择频道')
  expect((await ui.find({ type: 'Text', text: /还没有加入任何频道/ }))?.text).toContain('@PM')
  await ui.press({ key: 'join-C1' })
  expect(server.calls.find((c) => c.name === 'app_join_public_channel')?.args).toMatchObject({ identityId: 'bot-pm', channelId: 'C1' })
  expect(server.calls.at(-1)).toMatchObject({ name: 'app_select_view', args: { channelId: 'C1' } })
  expect(await ui.find({ type: 'Text', text: /^3\. / })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /hello/ }))?.text).toBe('hello @alice')
  await ui.unmount()
  server.close()
})

test('after unbinding, binding again asks for the channel, and any joined one can be picked', async ($, on) => {
  const clock = mock.clock(on)
  const server = fakeServer(on, { boundAtStart: true, twoChannels: true })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: OPEN_TOOL } as any)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Bound at session start: the last channel opens with no step 3.
  expect((await ui.find({ type: 'Text', text: /hello/ }))?.text).toBe('hello @alice')
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'unbind' })
  await ui.press({ key: 'unbind-confirm' })
  expect((await ui.find({ type: 'Text', text: /还没有绑定/ }))?.text).toBe('这个对话还没有绑定 Slack 身份。')

  await ui.press({ key: 'bind-U1' })
  expect((await ui.find({ type: 'Text', text: /^3\. / }))?.text).toBe('3. 选择频道')
  expect((await ui.find({ key: 'open-C2' }))?.props.label).toBe('#random（3 条未读）')
  // A person joins channels in Slack: no public list to join from.
  expect(await ui.find({ key: 'list-public' })).toBeUndefined()
  await ui.press({ key: 'open-C2' })
  expect(server.calls.at(-1)).toMatchObject({ name: 'app_select_view', args: { identityId: 'U1', channelId: 'C2', threadTs: null } })
  expect(await ui.find({ key: 'channel' })).toBeDefined()

  // Step 3 can also go back to step 2.
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'unbind' })
  await ui.press({ key: 'unbind-confirm' })
  await ui.press({ key: 'bind-U1' })
  await ui.press({ key: 'switch-identity' })
  expect(server.calls.at(-1)?.name).toBe('app_unbind_pane_identity')
  expect((await ui.find({ type: 'Text', text: /还没有绑定/ }))?.text).toBe('这个对话还没有绑定 Slack 身份。')

  await ui.unmount()
  server.close()
})

test('a Bot added by its token gets its missing permissions after one Allow in the browser', async ($, on) => {
  const { clock, server, ui } = await openUnbound($, on, { botActive: true, tokenBot: true, files: 'missing_scope', factory: true })
  await clock.settle()
  // The conversation stays quiet until the person asks: the note under the
  // image is all it shows.
  expect(await ui.find({ key: 'scope-prepare' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /还没有读取附件的权限/ }))?.text).toBe('这个 Bot 还没有读取附件的权限')
  expect((await ui.find({ key: 'file-reauth-' + FILES_TS }))?.props.label).toBe('补上权限')

  await ui.press({ key: 'file-reauth-' + FILES_TS })
  expect(server.calls.find((c) => c.name === 'app_prepare_bot_scopes')?.args).toEqual({ identityId: 'bot-pm' })
  expect(server.calls.filter((c) => c.name === 'app_open_external_url').map((c) => c.args.url)).toEqual([ALLOW_URL])
  expect((await ui.find({ type: 'Text', text: /^这个 Bot 还不能/ }))?.text).toBe('这个 Bot 还不能读取图片和文件、退出频道。')
  expect((await ui.find({ type: 'Text', text: /点 Allow/ }))?.text).toContain('剩下的由插件完成')
  expect(await ui.find({ type: 'Text', text: /接管不能撤销/ })).toBeDefined()
  expect((await ui.find({ key: 'scope-prepare' }))?.props.label).toBe('重新打开授权页')

  await ui.press({ key: 'scope-check' })
  expect((await ui.find({ type: 'Text', text: /还没检测到新权限/ }))?.text).toContain('请先在打开的 Slack 页面上完成')

  // Allowed, and installed by the server: the pane finds it by itself and loads the image.
  server.grantScopes()
  await clock.advance(5_000)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^这个 Bot 还不能/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /权限已经齐了/ }))?.text).toBe('✓ 权限已经齐了。')
  expect(await ui.find({ type: 'Image' })).toBeDefined()
  expect(await ui.find({ key: 'file-reauth-' + FILES_TS })).toBeUndefined()

  // And stops asking.
  const asked = server.names().filter((n) => n === 'app_check_bot_scopes').length
  await clock.advance(20_000)
  await clock.settle()
  expect(server.names().filter((n) => n === 'app_check_bot_scopes').length).toBe(asked)

  await ui.unmount()
  server.close()
})

test('settings and step 3 show what an imported Bot lacks, and take its new token', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { clipboard: 'xoxb-1-BOT', tokenBot: true })
  await ui.press({ key: 'import-paste' })
  expect((await ui.find({ type: 'Text', text: /^3\. / }))?.text).toBe('3. 选择频道')
  expect((await ui.find({ type: 'Text', text: /^这个 Bot 还不能/ }))?.text).toBe('这个 Bot 还不能读取图片和文件、退出频道。')
  // Picking a channel does not wait for it.
  await ui.press({ key: 'join-C1' })
  expect((await ui.find({ type: 'Text', text: /hello/ }))?.text).toBe('hello @alice')
  expect(await ui.find({ key: 'scope-prepare' })).toBeUndefined()

  await ui.press({ key: 'settings' })
  expect(server.names()).toContain('app_check_bot_scopes')
  // The person keeps the app to themselves: nothing adopts it.
  await ui.press({ key: 'scope-by-hand' })
  expect(server.calls.filter((c) => c.name === 'app_prepare_bot_scopes').map((c) => c.args)).toEqual([{ identityId: 'bot-pm', byHand: true }])
  expect(server.calls.at(-1)).toEqual({ name: 'app_open_external_url', args: { url: 'https://api.slack.com/apps/A1/oauth' } })
  expect((await ui.find({ type: 'Text', text: /Reinstall to Workspace/ }))?.text).toContain('权限已经加到它的 Slack 应用')
  // And may change their mind, either way.
  await ui.press({ key: 'scope-by-plugin' })
  expect(server.calls.filter((c) => c.name === 'app_prepare_bot_scopes').at(-1)?.args).toEqual({ identityId: 'bot-pm' })
  await ui.press({ key: 'scope-by-hand' })
  await ui.press({ key: 'scope-paste' })
  expect(server.calls.filter((c) => c.name === 'app_add_bot_token').at(-1)?.args).toEqual({
    paneId: 'claude-code:sess-1',
    botToken: 'xoxb-1-BOT',
    name: 'PM',
    existingIdentityId: 'bot-pm',
  })
  expect(await ui.find({ key: 'scope-page' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /权限已经齐了/ }))?.text).toBe('✓ 权限已经齐了。')
  await ui.unmount()
  server.close()
})

test('with no configuration token the repair asks for one, then goes on to the Allow page', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { botActive: true, tokenBot: true, files: 'missing_scope', clipboard: 'xoxe-1-NEW' })
  await ui.press({ key: 'file-reauth-' + FILES_TS })
  expect((await ui.find({ type: 'Text', text: /配置令牌。$/ }))?.text).toBe('补上权限要先保存一个 Slack 配置令牌。')
  expect(server.names()).not.toContain('app_open_external_url')
  await ui.press({ key: 'scope-config' })
  expect(server.calls.at(-1)).toEqual({ name: 'app_open_external_url', args: { url: 'https://api.slack.com/apps' } })

  await ui.press({ key: 'scope-config-paste' })
  expect(server.calls.find((c) => c.name === 'app_save_app_factory')?.args).toEqual({ configRefreshToken: 'xoxe-1-NEW' })
  expect(server.calls.at(-1)).toEqual({ name: 'app_open_external_url', args: { url: ALLOW_URL } })
  expect(await ui.find({ key: 'scope-config-paste' })).toBeUndefined()
  await ui.unmount()
  server.close()
})

test('leaving without the scope sends a Bot added by its token to the Allow page', async ($, on) => {
  const { server, ui } = await openUnbound($, on, { botActive: true, tokenBot: true, leave: 'missing_scope', factory: true })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'leave-C1' })
  await ui.press({ key: 'leave-confirm' })
  expect((await ui.find({ type: 'Text', text: /再点退出/ }))?.text).toBe('这个 Bot 还没有退出频道的权限。补上权限，再点退出。')
  expect(await ui.find({ key: 'leave-reauth' })).toBeUndefined()
  await ui.press({ key: 'leave-scopes' })
  expect(server.calls.at(-1)).toEqual({ name: 'app_open_external_url', args: { url: ALLOW_URL } })
  expect(await ui.find({ key: 'leave-scopes' })).toBeUndefined()
  expect(await ui.find({ key: 'scope-check' })).toBeDefined()
  await ui.unmount()
  server.close()
})
