// Slack pane for the desktop app's Code tab and the terminal.
//
// The MCP App sidebar cannot act in the Code tab: the host refuses the view's
// tools/call there. This mod draws a reduced sidebar in a pane instead and
// reaches the plugin's own app_* tools by starting a second copy of the
// plugin's MCP server over stdio (polling disabled, so the copy Claude Code
// started keeps the listener). Both copies share the per-host data folder and
// see the session through CLAUDE_CODE_SESSION_ID, as $.process.hookEnv() hands
// it on. Links open in the system default browser through
// app_open_external_url.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { PaneChannel, PaneIdentity, PaneMessage, PanePublicChannel, PaneView } from '../types'

type Engine = EngineInterface
type Timer = ReturnType<Engine['clock']['every']>
type ChildToken = Awaited<ReturnType<Engine['process']['open']>>['token']
// Server payloads are plain JSON shaped by src/server/mcp-server.mjs.
type Payload = { [key: string]: any }

const PANE = 'slack'
const OPEN_TOOL = 'mcp__plugin_slack-sidebar_slack-sidebar__open_slack_sidebar'
const POLL_MS = 3_000
const OAUTH_POLL_MS = 1_500
const CALL_TIMEOUT_MS = 30_000
const MESSAGE_LIMIT = 40
const OAUTH_ACTIVE = new Set(['waiting', 'exchanging'])
const PUBLIC_CHANNEL_LIMIT = 30
// Body rows asked for while the pane is seated above the prompt: more content
// scrolls inside it instead of pushing the conversation up.
const PANE_ROWS = 14
// Where the person makes the Slack App configuration token, once.
const SLACK_APPS_URL = 'https://api.slack.com/apps'

const INITIAL: PaneView = {
  phase: 'closed',
  stage: 'unbound',
  bound: null,
  identities: [],
  channels: [],
  channelId: null,
  threadTs: null,
  messages: [],
  threadMessages: [],
  oauth: { status: 'idle', error: '', url: '' },
  factory: { isReady: false, masked: '', notice: '' },
  duplicate: null,
  publicChannels: null,
  joinHint: '',
  conflictId: null,
  notice: '',
  error: '',
  busy: false,
  sent: 0,
  formKey: 0,
  isPaneOpen: false,
}

// Change the tag whenever PaneView changes: it declines what an earlier
// version stored, which outlives a reload.
const view = atom({ plugin: 'slack-sidebar', key: 'view' } as const, INITIAL, { shape: 'view-3' })

// $ is never stored: each helper takes the $ of the hook or timer that calls
// it. session.start leaves two closures over its own $, so the long-lived work
// (the child's read loop, the poll timer) runs on the session's $.
let openOnSession: (() => Promise<void>) | null = null
let connectOnSession: (() => Promise<ChildToken>) | null = null
let pluginEnv: Record<string, string> = {}
let paneId = ''
let child: ChildToken | null = null
let connecting: Promise<ChildToken> | null = null
let buffer = ''
let nextRequestId = 1
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
let lastSeq = 0
let pollTimer: Timer | null = null
let oauthTimer: Timer | null = null
let isPolling = false
let isDelivering = false
let shownLatestTs = ''
const userNames = new Map<string, string>()
const channelNames = new Map<string, string>()

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

// ---------------------------------------------------------------------------
// Bridge: newline-delimited JSON-RPC to a private copy of the MCP server.

function settle(line: string) {
  let msg: { id?: unknown; result?: unknown; error?: { message?: string } }
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (typeof msg.id !== 'number') return
  const waiter = pending.get(msg.id)
  if (!waiter) return
  pending.delete(msg.id)
  if (msg.error) waiter.reject(new Error(msg.error.message || 'Slack 服务出错'))
  else waiter.resolve(msg.result)
}

function failPending(reason: string) {
  for (const waiter of pending.values()) waiter.reject(new Error(reason))
  pending.clear()
}

async function readLoop($: Engine, token: ChildToken) {
  try {
    for (;;) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) break
      if (!('text' in piece) || piece.stream !== 'stdout') continue
      buffer += piece.text
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (line) settle(line)
      }
    }
  } catch {
    // The child ended or its stream failed.
  } finally {
    if (child === token) {
      child = null
      buffer = ''
      failPending('Slack 服务已退出')
    }
  }
}

async function write($: Engine, token: ChildToken, body: object) {
  await $.process.send({ token, text: JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n' })
}

function request($: Engine, token: ChildToken, method: string, params: object): Promise<unknown> {
  const id = nextRequestId++
  const answer = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }))
  const timeout = $.clock.after(CALL_TIMEOUT_MS, () => {
    const waiter = pending.get(id)
    if (!waiter) return
    pending.delete(id)
    waiter.reject(new Error('Slack 服务没有响应'))
  })
  write($, token, { id, method, params }).catch((err) => {
    const waiter = pending.get(id)
    if (!waiter) return
    pending.delete(id)
    waiter.reject(new Error(messageOf(err)))
  })
  return answer.finally(() => timeout.cancel())
}

async function startChild($: Engine): Promise<ChildToken> {
  const root = pluginEnv.CLAUDE_PLUGIN_ROOT
  if (!root) throw new Error('找不到 Slack Sidebar 插件目录')
  const { token } = await $.process.open({
    argv: ['node', root + '/src/server/mcp-server.mjs'],
    cwd: root,
    env: { ...pluginEnv, SLACK_SIDEBAR_HOST: 'claude-code', SLACK_SIDEBAR_POLL_MODE: 'disabled' },
  })
  child = token
  buffer = ''
  void readLoop($, token)
  try {
    await request($, token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'slack-sidebar-pane', version: '1.0.0' },
    })
    await write($, token, { method: 'notifications/initialized' })
    return token
  } catch (err) {
    if (child === token) child = null
    await $.process.close({ token }).catch(() => {})
    throw err
  }
}

async function connect($: Engine): Promise<ChildToken> {
  if (child) return child
  connecting ??= startChild($).finally(() => {
    connecting = null
  })
  return connecting
}

async function callTool($: Engine, name: string, args: Record<string, unknown> = {}): Promise<Payload> {
  const token = child ?? (connectOnSession ? await connectOnSession() : await connect($))
  const result = (await request($, token, 'tools/call', { name, arguments: args })) as
    | { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload }
    | undefined
  if (result?.isError) {
    const text = result.content?.find((block) => block.type === 'text')?.text
    throw new Error(text || '操作失败')
  }
  return result?.structuredContent ?? {}
}

function stopTimers() {
  pollTimer?.cancel()
  pollTimer = null
  oauthTimer?.cancel()
  oauthTimer = null
}

async function shutdown($: Engine) {
  stopTimers()
  const token = child
  child = null
  buffer = ''
  failPending('Slack 面板已关闭')
  if (token) await $.process.close({ token }).catch(() => {})
  await patch($, (v) => ({ ...v, phase: 'closed', busy: false }))
}

// ---------------------------------------------------------------------------
// Payload to view.

function pad(n: number) {
  return String(n).padStart(2, '0')
}

function timeOf(ts: string) {
  const date = new Date(Number(ts) * 1000)
  if (!Number.isFinite(date.getTime())) return ''
  const clock = pad(date.getHours()) + ':' + pad(date.getMinutes())
  const today = new Date()
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  return sameDay ? clock : date.getMonth() + 1 + '/' + date.getDate() + ' ' + clock
}

function slackText(text: string) {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id: string, label?: string) => '@' + (label || userNames.get(id) || id))
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) => '#' + (label || channelNames.get(id) || id))
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g, (_, label?: string) => label || '@group')
    .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<((?:https?|mailto):[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function rememberUsers(list: unknown) {
  if (!Array.isArray(list)) return
  for (const user of list) {
    if (user?.id) userNames.set(user.id, user.display_name || user.real_name || user.name || user.id)
  }
}

function toIdentity(raw: Payload): PaneIdentity {
  const name = String(raw.name || raw.handle || raw.id)
  const team = raw.teamName ? ' · ' + raw.teamName : ''
  const lease = raw.lease
  return {
    id: String(raw.id),
    label: (raw.kind === 'bot' ? 'Bot ' : '') + '@' + name + team,
    kind: raw.kind === 'user' ? 'user' : 'bot',
    isInUseElsewhere: Boolean(lease?.active && lease.pane_id && lease.pane_id !== paneId),
    authNotice: String(raw.authNotice?.message || ''),
    canReauth: raw.kind === 'user' || Boolean(raw.hasClientCredentials),
  }
}

function toPublicChannel(raw: Payload): PanePublicChannel {
  return { id: String(raw.id), label: '#' + String(raw.name || raw.id), isMember: Boolean(raw.isMember) }
}

function toChannel(raw: Payload): PaneChannel {
  const kind = String(raw.kind || '')
  const name = String(raw.name || raw.id).replace(/^DM:\s*/i, '')
  channelNames.set(String(raw.id), name)
  const label = kind === 'im' ? '@' + name : kind === 'mpim' ? name : '#' + name
  return { id: String(raw.id), label, unread: Number(raw.unread_count) || 0 }
}

function toMessage(raw: Payload): PaneMessage {
  return {
    ts: String(raw.ts),
    author: String(raw.user_name || userNames.get(raw.user_id) || raw.user_id || 'Slack'),
    time: timeOf(String(raw.ts)),
    text: slackText(String(raw.text || '')),
    replies: Number(raw.reply_count) || 0,
  }
}

async function applyPayload($: Engine, data: Payload) {
  rememberUsers(data.users)
  if (typeof data.seq === 'number') lastSeq = data.seq
  const channels = Array.isArray(data.channels) ? data.channels.map(toChannel) : null
  const identities = Array.isArray(data.identities) ? data.identities.map(toIdentity) : null
  const messages = Array.isArray(data.messages) ? data.messages.slice(-MESSAGE_LIMIT).map(toMessage) : null
  const threadMessages = Array.isArray(data.threadMessages)
    ? data.threadMessages.slice(-MESSAGE_LIMIT).map(toMessage)
    : null
  const bound = 'boundIdentity' in data ? (data.boundIdentity ? toIdentity(data.boundIdentity) : null) : undefined
  const next = await update($, view, (v) => {
    const out: PaneView = { ...v }
    if (data.stage === 'unbound' || data.stage === 'wait_channel' || data.stage === 'active') out.stage = data.stage
    if (bound !== undefined) out.bound = bound
    if (identities) out.identities = identities
    if (channels) out.channels = channels
    if (data.activeView) {
      out.channelId = data.activeView.channelId ?? null
      out.threadTs = data.activeView.threadTs ?? null
    }
    if (messages) out.messages = messages
    if (threadMessages) out.threadMessages = threadMessages
    if (data.appFactory) {
      out.factory = {
        isReady: Boolean(data.appFactory.configured),
        masked: String(data.appFactory.refreshTokenMasked || data.appFactory.configTokenMasked || ''),
        notice: String(data.appFactory.authNotice?.message || ''),
      }
    }
    if (data.oauthStatus) {
      out.oauth = {
        status: String(data.oauthStatus.status || 'idle'),
        error: String(data.oauthStatus.error || ''),
        url: String(data.oauthStatus.authorizeUrl || ''),
      }
    }
    return out
  })
  const list = next.threadTs ? next.threadMessages : next.messages
  const latest = (next.threadTs || '') + ':' + (list[list.length - 1]?.ts || '')
  if (latest !== shownLatestTs) {
    shownLatestTs = latest
    void $.ui.scroll({ in: PANE, to: 'end' }).catch(() => {})
  }
}

function patch($: Engine, fn: (v: PaneView) => PaneView) {
  return update($, view, fn)
}

// Runs one action from a press: buttons return at once, the work goes on.
async function act($: Engine, work: () => Promise<void>) {
  await patch($, (v) => ({ ...v, busy: true, error: '', notice: '' }))
  try {
    await work()
  } catch (err) {
    await patch($, (v) => ({ ...v, error: messageOf(err) }))
  } finally {
    await patch($, (v) => ({ ...v, busy: false }))
  }
}

// ---------------------------------------------------------------------------
// Live updates and wakeups.

async function deliverWakeups($: Engine, items: Payload[], boundId: string | undefined) {
  if (isDelivering) return
  isDelivering = true
  try {
    for (const item of items) {
      if (!item || item.identityId !== boundId) continue
      try {
        const claim = await callTool($, 'app_claim_inbox_wakeup', {
          paneId,
          identityId: item.identityId,
          inboxId: item.id,
        })
        if (!claim.claimed) continue
        // Resolves when the prompt enters: at once while the session is idle,
        // else when the running turn ends.
        const entered = await $.prompt.submit({ text: String(item.prompt || '') })
        const isSent = !('drop' in entered && entered.drop)
        await callTool($, 'app_finish_inbox_wakeup', {
          inboxId: item.id,
          identityId: item.identityId,
          status: isSent ? 'sent' : 'failed',
          detail: isSent ? 'dispatched via Claude Code pane' : 'prompt refused',
        })
      } catch (err) {
        await callTool($, 'app_finish_inbox_wakeup', {
          inboxId: item.id,
          identityId: item.identityId,
          status: 'failed',
          detail: messageOf(err),
        }).catch(() => {})
      }
    }
  } finally {
    isDelivering = false
  }
}

async function pollOnce($: Engine) {
  if (isPolling) return
  isPolling = true
  try {
    const before = await read($, view)
    const asked = {
      identityId: before.bound?.id,
      channelId: before.channelId,
      threadTs: before.threadTs,
    }
    const res = await callTool($, 'app_poll_updates', {
      paneId,
      identityId: asked.identityId,
      lastSeq,
      channelId: asked.channelId ?? undefined,
      threadTs: asked.threadTs,
    })
    if (res.leaseLost) {
      await patch($, (v) => ({
        ...v,
        stage: 'unbound',
        bound: null,
        channels: [],
        channelId: null,
        threadTs: null,
        messages: [],
        threadMessages: [],
        publicChannels: null,
        joinHint: '',
        notice: '这个身份已被其他会话接管。',
      }))
      await applyPayload($, { ...res, boundIdentity: null })
      return
    }
    const now = await read($, view)
    if (
      now.bound?.id === asked.identityId &&
      now.channelId === asked.channelId &&
      now.threadTs === asked.threadTs
    ) {
      await applyPayload($, res)
    }
    if (Array.isArray(res.pendingWakeups) && res.pendingWakeups.length > 0) {
      void deliverWakeups($, res.pendingWakeups, now.bound?.id)
    }
  } catch {
    // A failed poll is retried on the next tick; a dead child restarts then.
  } finally {
    isPolling = false
  }
}

async function checkOAuth($: Engine) {
  try {
    const res = await callTool($, 'app_get_oauth_status', { paneId })
    await applyPayload($, res)
    const status = String(res.oauthStatus?.status || 'idle')
    if (OAUTH_ACTIVE.has(status)) return
    oauthTimer?.cancel()
    oauthTimer = null
    if (status === 'succeeded') {
      const name = res.boundIdentity?.name
      const isBot = res.boundIdentity?.kind === 'bot'
      const done = name ? (isBot ? '已授权并绑定 Bot @' : '已登录并绑定 @') + name : '授权成功'
      await patch($, (v) => ({ ...v, notice: done, duplicate: null }))
      await applyPayload($, await callTool($, 'app_get_bootstrap', { paneId, refresh: false }))
      await offerChannels($)
    } else if (res.oauthStatus?.error) {
      await patch($, (v) => ({ ...v, error: String(res.oauthStatus.error) }))
    }
  } catch {
    // Retried on the next tick.
  }
}

function watchOAuth($: Engine) {
  if (oauthTimer) return
  oauthTimer = $.clock.every(OAUTH_POLL_MS, () => void checkOAuth($))
}

function startPolling($: Engine) {
  pollTimer ??= $.clock.every(POLL_MS, () => void pollOnce($))
}

// ---------------------------------------------------------------------------
// Actions.

async function openPane($: Engine) {
  await $.ui.open({ id: PANE, title: 'Slack', rows: PANE_ROWS })
  await patch($, (v) => ({ ...v, isPaneOpen: true }))
  if (pollTimer) return
  await patch($, (v) => ({ ...v, phase: 'connecting', error: '' }))
  try {
    const res = await callTool($, 'app_get_bootstrap', { paneId, refresh: false })
    await applyPayload($, res)
    await patch($, (v) => ({ ...v, phase: 'ready' }))
    startPolling($)
    if (OAUTH_ACTIVE.has(String(res.oauthStatus?.status))) watchOAuth($)
    await offerChannels($)
  } catch (err) {
    await patch($, (v) => ({ ...v, phase: 'failed', error: messageOf(err) }))
  }
}

// At session start, with the pane closed: learn the binding for the band
// above the prompt. A bound identity keeps polling, so its wakeups reach this
// session; an unbound session lets the child go until the pane opens.
async function loadStatus($: Engine) {
  await patch($, (v) => ({ ...v, phase: 'connecting', error: '' }))
  try {
    const res = await callTool($, 'app_get_bootstrap', { paneId, refresh: false })
    await applyPayload($, res)
    const v = await patch($, (cur) => ({ ...cur, phase: 'ready' }))
    if (v.bound) startPolling($)
    // The pane may have opened meanwhile: it keeps the child then.
    else if (!v.isPaneOpen && !OAUTH_ACTIVE.has(v.oauth.status)) await shutdown($)
  } catch (err) {
    await patch($, (v) => ({ ...v, phase: 'failed', error: messageOf(err) }))
  }
}

// Closing the pane hides it; a bound identity stays live for the band and
// for wakeups.
async function paneClosed($: Engine) {
  const v = await patch($, (cur) => ({ ...cur, isPaneOpen: false }))
  if (!v.bound && !OAUTH_ACTIVE.has(v.oauth.status)) await shutdown($)
}

async function refresh($: Engine) {
  const v = await read($, view)
  if (v.stage === 'wait_channel' && v.bound) {
    await applyPayload($, await callTool($, 'app_refresh_channels', { paneId, identityId: v.bound.id }))
  }
  await applyPayload($, await callTool($, 'app_get_bootstrap', { paneId, refresh: true }))
  await patch($, (cur) => ({ ...cur, phase: 'ready', publicChannels: null, joinHint: '' }))
  await offerChannels($)
  // A pane that failed to connect starts its updates on the session's $.
  if (!pollTimer) await openOnSession?.()
}

async function startLogin($: Engine) {
  const res = await callTool($, 'app_start_user_oauth', { paneId })
  await applyPayload($, res)
  const url = String(res.oauthStatus?.authorizeUrl || '')
  if (url) await callTool($, 'app_open_external_url', { url })
  watchOAuth($)
}

async function openUrl($: Engine, url: string) {
  await callTool($, 'app_open_external_url', { url })
}

async function cancelLogin($: Engine) {
  oauthTimer?.cancel()
  oauthTimer = null
  await applyPayload($, await callTool($, 'app_cancel_oauth', { paneId }))
}

async function bindIdentity($: Engine, identityId: string, force: boolean) {
  const res = await callTool($, 'app_bind_pane_identity', { paneId, identityId, force })
  if (res.bound === false && res.conflict) {
    await patch($, (v) => ({ ...v, conflictId: identityId, notice: '这个身份正在其他会话中使用。' }))
    return
  }
  await applyPayload($, res)
  const name = res.boundIdentity?.name
  await patch($, (v) => ({ ...v, conflictId: null, duplicate: null, notice: name ? '已绑定 @' + name : '' }))
  await applyPayload($, await callTool($, 'app_get_bootstrap', { paneId, refresh: false }))
  await offerChannels($)
}

// ---------------------------------------------------------------------------
// Bots: the factory token, creating a Bot, authorizing, joining channels.

type TokenKind = 'refresh' | 'access' | 'bot' | 'invalid'

function tokenKind(token: string): TokenKind {
  if (token.startsWith('xoxe-1-')) return 'refresh'
  if (token.startsWith('xoxe.xoxp-')) return 'access'
  if (token.startsWith('xoxb-')) return 'bot'
  return 'invalid'
}

// Reads the clipboard on the host, so a token is never drawn in the pane or
// written into the conversation. Only a press of the person's runs it.
async function readClipboard($: Engine): Promise<string> {
  const { sysname } = await $.session.machine()
  const readers: string[][] =
    sysname === 'Darwin'
      ? [['pbpaste']]
      : sysname === 'Windows_NT'
        ? [['powershell', '-NoProfile', '-Command', 'Get-Clipboard']]
        : [['wl-paste', '--no-newline'], ['xclip', '-selection', 'clipboard', '-o'], ['xsel', '--clipboard', '--output']]
  for (const argv of readers) {
    try {
      const { exitCode, stdout } = await $.process.run(argv, { timeoutMs: 5_000 })
      if (exitCode === 0) return stdout.trim()
    } catch {
      // Try the next reader.
    }
  }
  throw new Error('读不到剪贴板。请把令牌粘贴到下面的输入框。')
}

async function submitToken($: Engine, raw: string) {
  const token = raw.trim()
  const kind = tokenKind(token)
  if (kind === 'invalid') {
    throw new Error('这不是 Slack 令牌。请复制以 xoxe-1- 开头的 Refresh Token。')
  }
  if (kind === 'bot') {
    const res = await callTool($, 'app_add_bot_token', { paneId, botToken: token })
    await applyPayload($, res)
    await patch($, (v) => ({ ...v, notice: '已绑定 Bot @' + String(res.boundIdentity?.name || 'Slack Bot') }))
    await applyPayload($, await callTool($, 'app_get_bootstrap', { paneId, refresh: false }))
    await offerChannels($)
    return
  }
  const args = kind === 'refresh' ? { configRefreshToken: token } : { configToken: token }
  await applyPayload($, await callTool($, 'app_save_app_factory', args))
  await patch($, (v) => ({ ...v, notice: '已授权自动创建 Bot。下一步：填 Bot 英文名。' }))
}

// Each submit mounts a new, empty field: a token never stays in one.
async function withFreshForm($: Engine, work: () => Promise<void>) {
  try {
    await work()
  } finally {
    await patch($, (v) => ({ ...v, formKey: v.formKey + 1 }))
  }
}

async function pasteToken($: Engine) {
  await submitToken($, await readClipboard($))
}

async function clearFactory($: Engine) {
  await applyPayload($, await callTool($, 'app_save_app_factory', { clear: true }))
}

async function createBot($: Engine, rawName: string, allowDuplicate: boolean) {
  const name = rawName.trim().replace(/^@+/, '')
  if (!name) throw new Error('请输入 Bot 英文名称，例如 PM、Lead、Coder。')
  const res = await callTool($, 'app_create_bot_via_factory', { paneId, name, allowDuplicate })
  if (res.duplicate) {
    await applyPayload($, { identities: res.identities, seq: res.seq })
    const existing = res.existingIdentity ? toIdentity(res.existingIdentity) : null
    await patch($, (v) => ({ ...v, duplicate: { name, existing } }))
    return
  }
  await patch($, (v) => ({ ...v, duplicate: null }))
  await applyPayload($, res)
  const url = String(res.oauthStatus?.authorizeUrl || '')
  if (url) await callTool($, 'app_open_external_url', { url })
  watchOAuth($)
}

async function reauthIdentity($: Engine, identityId: string) {
  const res = await callTool($, 'app_reauth_identity_oauth', { paneId, identityId })
  await applyPayload($, res)
  const url = String(res.oauthStatus?.authorizeUrl || '')
  if (url) await callTool($, 'app_open_external_url', { url })
  watchOAuth($)
}

async function loadPublicChannels($: Engine) {
  const v = await read($, view)
  if (!v.bound) return
  const res = await callTool($, 'app_list_public_channels', { identityId: v.bound.id })
  const list = Array.isArray(res.publicChannels) ? res.publicChannels.map(toPublicChannel) : []
  await patch($, (cur) => ({
    ...cur,
    publicChannels: list.filter((c: PanePublicChannel) => !c.isMember).slice(0, PUBLIC_CHANNEL_LIMIT),
    joinHint: String(res.publicChannelsError || ''),
  }))
}

// A Bot that joined no channel yet gets the public ones to pick from.
async function offerChannels($: Engine) {
  const v = await read($, view)
  if (v.stage !== 'wait_channel' || !v.bound || v.publicChannels !== null) return
  await loadPublicChannels($).catch(() => {})
}

async function joinChannel($: Engine, channelId: string) {
  const v = await read($, view)
  if (!v.bound) return
  const res = await callTool($, 'app_join_public_channel', { paneId, identityId: v.bound.id, channelId })
  if (!res.joined) {
    const hint = res.missingScope
      ? '这个 Bot 不能自己加入频道。请在 Slack 的频道里输入 ' + String(res.inviteCommand || '/invite')
      : String(res.apiError || '加入频道失败')
    await patch($, (cur) => ({ ...cur, joinHint: hint }))
    return
  }
  await applyPayload($, res)
  await patch($, (cur) => ({ ...cur, publicChannels: null, joinHint: '' }))
}

async function selectChannel($: Engine, channelId: string) {
  const v = await read($, view)
  if (!v.bound) return
  await patch($, (cur) => ({ ...cur, channelId, threadTs: null, messages: [], threadMessages: [] }))
  await applyPayload(
    $,
    await callTool($, 'app_select_view', { paneId, identityId: v.bound.id, channelId, threadTs: null, refresh: false }),
  )
}

async function openThread($: Engine, threadTs: string) {
  const v = await read($, view)
  if (!v.bound || !v.channelId) return
  const parent = v.messages.find((m) => m.ts === threadTs)
  await patch($, (cur) => ({ ...cur, threadTs, threadMessages: parent ? [parent] : [] }))
  const base = { identityId: v.bound.id, channelId: v.channelId, threadTs }
  await applyPayload($, await callTool($, 'app_select_view', { ...base, paneId, refresh: false }))
  await applyPayload($, await callTool($, 'app_sync_thread', base))
}

async function closeThread($: Engine) {
  const v = await read($, view)
  await patch($, (cur) => ({ ...cur, threadTs: null, threadMessages: [] }))
  if (!v.bound || !v.channelId) return
  await applyPayload(
    $,
    await callTool($, 'app_select_view', {
      paneId,
      identityId: v.bound.id,
      channelId: v.channelId,
      threadTs: null,
      refresh: false,
    }),
  )
}

async function send($: Engine, text: string) {
  const v = await read($, view)
  if (!v.bound || !v.channelId) return
  const res = await callTool($, 'app_send_message', {
    paneId,
    identityId: v.bound.id,
    channelId: v.channelId,
    text,
    threadTs: v.threadTs,
  })
  await applyPayload($, res)
  // A new key mounts an empty reply field.
  await patch($, (cur) => ({ ...cur, sent: cur.sent + 1 }))
}

// ---------------------------------------------------------------------------
// The band above the prompt.

function bandLine(v: PaneView): { text: string; color?: string; isQuiet: boolean } {
  if (OAUTH_ACTIVE.has(v.oauth.status)) return { text: 'Slack · 等待浏览器里的授权', color: 'warning', isQuiet: false }
  if (v.bound) {
    if (v.bound.authNotice) return { text: 'Slack · ' + v.bound.label + ' · 需要重新授权', color: 'warning', isQuiet: false }
    return { text: 'Slack · 已绑定 ' + v.bound.label, color: 'success', isQuiet: false }
  }
  if (v.phase === 'connecting') return { text: 'Slack · 正在读取绑定状态', isQuiet: true }
  if (v.phase === 'failed') return { text: 'Slack · 连接失败：' + v.error, color: 'error', isQuiet: false }
  return { text: 'Slack · 这个对话还没有绑定身份', isQuiet: true }
}

// ---------------------------------------------------------------------------
// Hooks.

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    pluginEnv = await $.process.hookEnv()
    paneId = 'claude-code:' + (pluginEnv.CLAUDE_CODE_SESSION_ID || 'session')
    openOnSession = () => openPane($)
    connectOnSession = () => connect($)
    // A reload keeps an open pane open: bring its data back.
    const panes = await $.ui.panes()
    if (panes.some((pane) => pane.id === PANE)) void openPane($)
    else void loadStatus($)
    return started
  })

  on('session.end', async ($, e, next) => {
    await shutdown($)
    openOnSession = null
    connectOnSession = null
    return next(e)
  })

  // The existing entry stays: the slack-sidebar skill has Claude call
  // open_slack_sidebar, and the pane opens beside the conversation.
  on('tool.call', { tool: OPEN_TOOL }, async ($, e, next) => {
    const ran = await next(e)
    void (openOnSession ? openOnSession() : openPane($))
    return ran
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    const closed = await next(e)
    // Before the hook returns: its $ ends with the dispatch.
    await paneClosed($).catch(() => {})
    return closed
  })

  // The row above the prompt: who this conversation is bound to, and a button
  // that opens or hides the pane.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const v = await read($, view)
    const line = bandLine(v)
    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Text color={line.color} dimColor={line.isQuiet} wrap="truncate-end">
          {line.text}
        </Text>
        {v.isPaneOpen ? (
          <Button
            key="slack-pane-hide"
            plain
            label="收起面板"
            onPress={async () => {
              // A plugin's own close does not reach its own ui.close hook.
              await $.ui.close({ id: PANE }).catch(() => {})
              await paneClosed($).catch(() => {})
            }}
          />
        ) : (
          <Button
            key="slack-pane-open"
            plain
            label="打开 Slack 面板"
            onPress={() => {
              void (openOnSession ? openOnSession() : openPane($))
            }}
          />
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Select } = $.ui.resolve(e)
    const v = await read($, view)

    // Minimized on the desktop app: one glance, no controls.
    if (e.props.placement === 'widget') {
      const latest = (v.threadTs ? v.threadMessages : v.messages).at(-1)
      return (
        <Box flexDirection="column">
          <Text wrap="truncate-end">{bandLine(v).text}</Text>
          {latest ? <Text dimColor wrap="truncate-end">{latest.author + '：' + latest.text}</Text> : null}
        </Box>
      )
    }
    const press = (work: () => Promise<void>) => () => {
      void act($, work)
    }

    const header = (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center">
        <Text weight="semibold" wrap="truncate-end">
          {v.bound ? v.bound.label : 'Slack'}
        </Text>
        <Button key="refresh" plain label={v.busy ? '处理中' : '刷新'} onPress={press(() => refresh($))} />
      </Box>
    )

    const status = (
      <Box flexDirection="column">
        {v.error ? <Text color="error">{v.error}</Text> : null}
        {v.notice ? <Text color="success">{v.notice}</Text> : null}
      </Box>
    )

    if (v.phase === 'connecting' || v.phase === 'closed') {
      return (
        <Box flexDirection="column">
          {header}
          <Text dimColor>正在连接 Slack Sidebar...</Text>
          {status}
        </Box>
      )
    }

    if (v.phase === 'failed') {
      return (
        <Box flexDirection="column">
          {header}
          {status}
          <Button key="retry" label="重试" onPress={press(() => refresh($))} />
        </Box>
      )
    }

    const isAuthorizing = OAUTH_ACTIVE.has(v.oauth.status)
    const waiting = isAuthorizing ? (
      <Box flexDirection="column">
        <Text>已在系统默认浏览器打开 Slack 授权页。授权完成后，这里会自动刷新。</Text>
        {v.oauth.url ? (
          <Button key="reopen" label="重新打开授权页" onPress={press(() => openUrl($, v.oauth.url))} />
        ) : null}
        <Button key="cancel" plain label="取消授权" onPress={press(() => cancelLogin($))} />
      </Box>
    ) : null

    if (v.stage === 'unbound' || !v.bound) {
      const duplicate = v.duplicate
      const botSection = v.factory.isReady ? (
        <Box flexDirection="column">
          <Text weight="semibold">创建 Bot</Text>
          <Box flexDirection="row" gap={1} alignItems="center">
            <Text dimColor>{'已授权自动创建' + (v.factory.masked ? '（' + v.factory.masked + '）' : '')}</Text>
            <Button key="factory-clear" plain label="更换" onPress={press(() => clearFactory($))} />
          </Box>
          {v.factory.notice ? <Text color="warning">{v.factory.notice}</Text> : null}
          <Input
            key={'bot-name-' + v.formKey}
            placeholder="Bot 英文名称，例如 PM、Lead、Coder"
            submitLabel="创建并授权"
            onSubmit={(text) => {
              const name = text.trim()
              if (name) void act($, () => createBot($, name, false))
            }}
          />
          {duplicate ? (
            <Box flexDirection="column">
              <Text>{'身份池里已有同名 Bot @' + duplicate.name + '。建议直接复用。'}</Text>
              {duplicate.existing ? (
                <Button
                  key="dup-reuse"
                  label={'绑定已有的 ' + duplicate.existing.label}
                  onPress={press(() => bindIdentity($, duplicate.existing?.id || '', false))}
                />
              ) : null}
              <Button key="dup-create" plain label="仍然新建" onPress={press(() => createBot($, duplicate.name, true))} />
            </Box>
          ) : null}
        </Box>
      ) : (
        <Box flexDirection="column">
          <Text weight="semibold">创建 Bot</Text>
          <Text dimColor>第一次创建 Bot 时，需要授权一次 Slack 配置令牌。以后只填英文名就能创建。</Text>
          <Button key="factory-open" label="1. 打开 Slack 获取配置令牌" onPress={press(() => openUrl($, SLACK_APPS_URL))} />
          <Text dimColor>在页面底部 Your App Configuration Tokens 点 Generate Token，复制 Refresh Token（xoxe-1- 开头）。</Text>
          <Button key="factory-paste" variant="primary" label="2. 从剪贴板读取令牌" onPress={press(() => pasteToken($))} />
          <Input
            key={'factory-token-' + v.formKey}
            placeholder="读不到剪贴板时，把令牌粘贴到这里"
            submitLabel="提交"
            onSubmit={(text) => {
              if (text.trim()) void act($, () => withFreshForm($, () => submitToken($, text)))
            }}
          />
          <Text dimColor>令牌只交给本机的插件服务，不会发到对话里。粘贴到输入框时，令牌会显示在面板上。剪贴板里是 xoxb- 开头的 Bot Token 时，会直接绑定这个 Bot。</Text>
        </Box>
      )
      return (
        <Box flexDirection="column">
          {header}
          {status}
          <Text>这个对话还没有绑定 Slack 身份。</Text>
          {waiting}
          {v.identities.length > 0 ? <Text weight="semibold">已接入的身份</Text> : null}
          {v.identities.map((identity) => (
            <Box key={'row-' + identity.id} flexDirection="column">
              <Button
                key={'bind-' + identity.id}
                label={identity.label + (identity.isInUseElsewhere ? '（其他会话在用）' : '')}
                onPress={press(() => bindIdentity($, identity.id, false))}
              />
              {identity.authNotice ? <Text color="warning">{identity.authNotice}</Text> : null}
              {identity.authNotice && identity.canReauth && !isAuthorizing ? (
                <Button key={'reauth-' + identity.id} plain label="重新授权" onPress={press(() => reauthIdentity($, identity.id))} />
              ) : null}
            </Box>
          ))}
          {v.conflictId ? (
            <Button
              key="takeover"
              label="仍然接管这个身份"
              onPress={press(() => bindIdentity($, v.conflictId || '', true))}
            />
          ) : null}
          {isAuthorizing ? null : botSection}
          {isAuthorizing ? null : (
            <Box flexDirection="column">
              <Text weight="semibold">真人账号</Text>
              <Button key="login" label="用 Slack 账号登录" onPress={press(() => startLogin($))} />
            </Box>
          )}
        </Box>
      )
    }

    const bound = v.bound
    const reauthRow = bound.authNotice ? (
      <Box flexDirection="column">
        <Text color="warning">{bound.authNotice}</Text>
        {bound.canReauth && !isAuthorizing ? (
          <Button key="reauth-bound" label="重新授权" onPress={press(() => reauthIdentity($, bound.id))} />
        ) : null}
      </Box>
    ) : null

    if (v.stage === 'wait_channel' || v.channels.length === 0) {
      const publicChannels = v.publicChannels
      return (
        <Box flexDirection="column">
          {header}
          {status}
          {waiting}
          {reauthRow}
          <Text>{bound.label} 还没有加入任何频道。</Text>
          {publicChannels === null ? (
            <Button key="list-public" label="查看可加入的公开频道" onPress={press(() => loadPublicChannels($))} />
          ) : publicChannels.length === 0 ? (
            <Text dimColor>没有可加入的公开频道。</Text>
          ) : (
            <Text dimColor>选一个公开频道加入：</Text>
          )}
          {(publicChannels ?? []).map((c) => (
            <Button key={'join-' + c.id} label={'加入 ' + c.label} onPress={press(() => joinChannel($, c.id))} />
          ))}
          {v.joinHint ? <Text color="warning">{v.joinHint}</Text> : null}
          <Text dimColor>私有频道要先在 Slack 里邀请它，再点“刷新”。</Text>
        </Box>
      )
    }

    const channel = v.channels.find((c) => c.id === v.channelId)
    const list = v.threadTs ? v.threadMessages : v.messages
    return (
      <Box flexDirection="column">
        {header}
        {status}
        {waiting}
        {reauthRow}
        <Select
          key="channel"
          options={v.channels.map((c) => ({ value: c.id, label: c.unread ? c.label + '（' + c.unread + '）' : c.label }))}
          value={v.channelId ?? undefined}
          onSelect={(id) => {
            void act($, () => selectChannel($, id))
          }}
        />
        {v.threadTs ? (
          <Box flexDirection="row" gap={1} alignItems="center">
            <Button key="back" plain label="返回频道" onPress={press(() => closeThread($))} />
            <Text dimColor>Thread</Text>
          </Box>
        ) : null}
        {list.length === 0 ? <Text dimColor>{v.channelId ? '还没有消息。' : '请先选择一个频道。'}</Text> : null}
        {list.map((m) => (
          <Box key={'m-' + m.ts} flexDirection="column">
            <Box flexDirection="row" gap={1}>
              <Text weight="semibold">{m.author}</Text>
              <Text dimColor>{m.time}</Text>
            </Box>
            <Text wrap="wrap">{m.text}</Text>
            {!v.threadTs && m.replies > 0 ? (
              <Button key={'thread-' + m.ts} plain label={m.replies + ' 条回复'} onPress={press(() => openThread($, m.ts))} />
            ) : null}
          </Box>
        ))}
        {v.channelId ? (
          <Input
            key={'reply-' + v.sent}
            rows={3}
            placeholder={v.threadTs ? '回复这个 Thread' : '发消息到 ' + (channel?.label || '频道')}
            submitLabel="发送"
            onSubmit={(text) => {
              const clean = text.trim()
              if (clean) void act($, () => send($, clean))
            }}
          />
        ) : null}
      </Box>
    )
  })
}
