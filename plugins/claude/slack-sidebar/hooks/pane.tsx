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
import type { BoxProps, ElementTable, EngineInterface, Register, Space } from 'claude-code'

import type { PaneChannel, PaneFile, PaneIdentity, PaneMessage, PanePublicChannel, PaneScopeGap, PaneSettings, PaneView } from '../types'
// Shared with the React panel: the protocol's types and the panel helpers.
import { APP_TITLE, classifySlackToken, isOAuthPending } from '../client/panel-client'
import type {
  PanelPayload,
  PanelTool,
  PanelToolArgs,
  PendingWakeup,
  PublicChannelOption,
  SafeIdentity,
  SlackChannel,
  SlackFile,
  SlackMessage,
} from '../client/protocol'

type Engine = EngineInterface
type Timer = ReturnType<Engine['clock']['every']>
type ChildToken = Awaited<ReturnType<Engine['process']['open']>>['token']
// Server payloads are plain JSON shaped by src/server/mcp-server.mjs.

const PANE = 'slack'
const OPEN_TOOL = 'mcp__plugin_slack-sidebar_slack-sidebar__open_slack_sidebar'
const POLL_MS = 3_000
const OAUTH_POLL_MS = 1_500
// How often, and how many times, to look for scopes while an app is installed again.
const SCOPE_POLL_MS = 5_000
const SCOPE_POLL_TRIES = 120
const CALL_TIMEOUT_MS = 30_000
const MESSAGE_LIMIT = 40
const PUBLIC_CHANNEL_LIMIT = 30
// Body rows asked for while the pane is seated above the prompt: more content
// scrolls inside it instead of pushing the conversation up.
const PANE_ROWS = 14
// Time for the pane to redraw before it is scrolled to its newest rows.
const FOLLOW_DELAY_MS = 150
// Where the person makes the Slack App configuration token, once.
const SLACK_APPS_URL = 'https://api.slack.com/apps'
// Image thumbnails: Slack's 360px one, for the newest images only, within
// what one drawing may carry (2 MiB of pictures in all).
const PREVIEW_WIDTH = 360
const PREVIEW_LIMIT = 6
const PREVIEW_BUDGET = 1_800_000
const IMAGE_COLUMNS = 30
// The text the cache gives a message that has files and no words.
const FILE_PLACEHOLDER = /^(\s*\[File: [^\]]*\])+\s*$/
const UNAVAILABLE_FILE: Record<string, string> = {
  hidden_by_limit: '超出工作区历史期限',
  deleted: '已删除',
  external: '外部文件',
}

const DEFAULT_SETTINGS: PaneSettings = {
  displayName: '',
  aliases: '',
  keywords: '',
  listenScope: 'all_joined',
  wakeEnabled: true,
  onMention: true,
  onDirectMessage: false,
  onAllMessages: false,
  maxHops: 10,
  cooldownSec: 0,
  pollSec: 3,
}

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
  screen: 'main',
  addMode: null,
  settings: DEFAULT_SETTINGS,
  isConfirmingUnbind: false,
  leavingId: null,
  leaveHint: '',
  leaveNeedsAuth: false,
  isScopeOpen: false,
}

// Change the tag whenever PaneView changes: it declines what an earlier
// version stored, which outlives a reload.
const view = atom({ plugin: 'slack-sidebar', key: 'view' } as const, INITIAL, { shape: 'view-9' })
// Counts the thumbnails loaded; their bytes stay in previewCache, which a
// reload empties and the next payload fills again.
const previews = atom({ plugin: 'slack-sidebar', key: 'previews' } as const, 0)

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
let scopeTimer: Timer | null = null
let isPolling = false
let isDelivering = false
let shownLatestTs = ''
const userNames = new Map<string, string>()
const channelNames = new Map<string, string>()
// Thumbnails by boundStamp and file ID. A new authorization or scope changes the
// stamp, so what the old token could not read is asked for again.
type Preview = { png: string; bytes: number } | 'missing_scope' | 'none'
const previewCache = new Map<string, Preview>()
const previewLoading = new Set<string>()
let boundStamp = ''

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

// Tool names and arguments are checked against the server's tool list.
async function callTool<T extends PanelTool>($: Engine, name: T, args: PanelToolArgs[T]): Promise<PanelPayload> {
  const token = child ?? (connectOnSession ? await connectOnSession() : await connect($))
  const result = (await request($, token, 'tools/call', { name, arguments: args })) as
    | { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: PanelPayload }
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
  scopeTimer?.cancel()
  scopeTimer = null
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

function toIdentity(raw: SafeIdentity): PaneIdentity {
  const name = String(raw.name || raw.handle || raw.id)
  const team = raw.teamName ? ' · ' + raw.teamName : ''
  const lease = raw.lease
  return {
    id: String(raw.id),
    label: (raw.kind === 'bot' ? 'Bot ' : '') + '@' + name + team,
    name,
    team: String(raw.teamName || ''),
    kind: raw.kind === 'user' ? 'user' : 'bot',
    isInUseElsewhere: Boolean(lease?.active && lease.pane_id && lease.pane_id !== paneId),
    authNotice: String(raw.authNotice?.message || ''),
    canReauth: raw.kind === 'user' || Boolean(raw.hasClientCredentials),
    scopeGap: raw.scopeGap ?? null,
  }
}

function toPublicChannel(raw: PublicChannelOption): PanePublicChannel {
  return { id: String(raw.id), label: '#' + String(raw.name || raw.id), isMember: Boolean(raw.isMember) }
}

function toChannel(raw: SlackChannel): PaneChannel {
  const kind = String(raw.kind || '')
  const name = String(raw.name || raw.id).replace(/^DM:\s*/i, '')
  channelNames.set(String(raw.id), name)
  const label = kind === 'im' ? '@' + name : kind === 'mpim' ? name : '#' + name
  return {
    id: String(raw.id),
    label,
    unread: Number(raw.unread_count) || 0,
    isMuted: Boolean(raw.muted),
    isWatched: Boolean(raw.watched),
  }
}

function listText(value: unknown) {
  return Array.isArray(value) ? value.map(String).join(', ') : String(value || '')
}

function toSettings(raw: SafeIdentity, pollSec: number): PaneSettings {
  const wakeup = raw.wakeup || {}
  return {
    displayName: String(raw.name || ''),
    aliases: listText(raw.aliases),
    keywords: listText(wakeup.triggerKeywords),
    listenScope: raw.listenScope === 'active_only' ? 'active_only' : 'all_joined',
    wakeEnabled: Boolean(wakeup.enabled),
    onMention: wakeup.triggerOnMention !== false,
    onDirectMessage: Boolean(wakeup.triggerOnDirectMessage),
    onAllMessages: Boolean(wakeup.triggerOnAllMessages),
    maxHops: Number(wakeup.maxAutomatedHops ?? 10),
    cooldownSec: Number(wakeup.cooldownSec ?? 0),
    pollSec,
  }
}

function sizeText(bytes: number) {
  if (!bytes) return ''
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB'
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

function toFile(raw: SlackFile): PaneFile {
  const why = raw.unavailable ? UNAVAILABLE_FILE[raw.unavailable] || '无法访问' : ''
  return {
    id: String(raw.id),
    name: String(raw.name || raw.id),
    detail: why || sizeText(Number(raw.size) || 0),
    permalink: why ? '' : String(raw.permalink || ''),
    isImage: Boolean(raw.is_image) && !why,
    width: Number(raw.width) || 0,
    height: Number(raw.height) || 0,
  }
}

function toMessage(raw: SlackMessage): PaneMessage {
  const files = Array.isArray(raw.files) ? raw.files.map(toFile) : []
  const text = String(raw.text || '')
  return {
    ts: String(raw.ts),
    author: String(raw.user_name || (raw.user_id && userNames.get(raw.user_id)) || raw.user_id || 'Slack'),
    authorId: String(raw.user_id || raw.bot_id || raw.user_name || 'slack'),
    time: timeOf(String(raw.ts)),
    text: files.length > 0 && FILE_PLACEHOLDER.test(text) ? '' : slackText(text),
    replies: Number(raw.reply_count) || 0,
    files,
  }
}

// What a message shows in one line: its text, or its files.
function messageLine(m: PaneMessage) {
  return m.text || m.files.map((f) => '[附件] ' + f.name).join(' ')
}

// Asks for the thumbnails of the newest images on screen, one at a time; each
// one loaded redraws the pane. PNG only: the pane's Image draws no other kind.
async function loadPreviews($: Engine) {
  const v = await read($, view)
  const identityId = v.bound?.id
  if (!identityId || !boundStamp) return
  const list = v.threadTs ? v.threadMessages : v.messages
  const wanted: string[] = []
  for (const m of [...list].reverse()) {
    for (const f of m.files) if (f.isImage && wanted.length < PREVIEW_LIMIT) wanted.push(f.id)
    if (wanted.length >= PREVIEW_LIMIT) break
  }
  for (const fileId of wanted) {
    const key = boundStamp + ':' + fileId
    if (previewCache.has(key) || previewLoading.has(key)) continue
    previewLoading.add(key)
    let got: Preview = 'none'
    try {
      const res = await callTool($, 'app_get_file_preview', { identityId, fileId, width: PREVIEW_WIDTH })
      const p = res.filePreview
      if (p?.data && p.mimetype === 'image/png') got = { png: p.data, bytes: Math.floor((p.data.length * 3) / 4) }
      else if (res.missingScope) got = 'missing_scope'
    } catch {
      got = 'none'
    } finally {
      previewLoading.delete(key)
    }
    previewCache.set(key, got)
    await update($, previews, (n) => (n ?? 0) + 1)
    // Every other file would fail the same way until the person authorizes.
    if (got === 'missing_scope') return
  }
}

async function applyPayload($: Engine, data: PanelPayload) {
  rememberUsers(data.users)
  if (data.boundIdentity) {
    const { id, updatedAt, scopeGap } = data.boundIdentity
    boundStamp = id + ':' + (updatedAt || 0) + ':' + (scopeGap?.missing.join(',') ?? '')
  }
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
    const pollSec = Number(data.config?.pollIntervalSec) || v.settings.pollSec
    if (data.boundIdentity) out.settings = toSettings(data.boundIdentity, pollSec)
    else out.settings = { ...out.settings, pollSec }
    // Settings belong to a bound identity: with none, the pane shows the rest.
    if (!out.bound) {
      out.screen = 'main'
      out.isScopeOpen = false
    }
    // An identity bound while the pane is live, whether created, imported or
    // logged in, goes to step 3 first: it picks or joins its channel there.
    else if (!v.bound && v.phase === 'ready') out.screen = 'channels'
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
  if (messages || threadMessages) void loadPreviews($).catch(() => {})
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

async function deliverWakeups($: Engine, items: PendingWakeup[], boundId: string | undefined) {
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
        leavingId: null,
        leaveHint: '',
        leaveNeedsAuth: false,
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
    if (isOAuthPending(status)) return
    oauthTimer?.cancel()
    oauthTimer = null
    if (status === 'succeeded') {
      const name = res.boundIdentity?.name
      const isBot = res.boundIdentity?.kind === 'bot'
      const done = name ? (isBot ? '已授权并绑定 Bot @' : '已登录并绑定 @') + name : '授权成功'
      const note = res.oauthStatus?.note
      await patch($, (v) => ({ ...v, notice: note ? `${done}。${note}` : done, duplicate: null }))
      await applyPayload($, await callTool($, 'app_get_bootstrap', { paneId, refresh: false }))
      await offerChannels($)
    } else if (res.oauthStatus?.error) {
      const failure = String(res.oauthStatus.error)
      await patch($, (v) => ({ ...v, error: failure }))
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

// Brings the newest messages and the reply field into view once the pane has
// redrawn. The desktop scrolls the whole pane, so the field moves with it.
function followEnd($: Engine) {
  $.clock.after(FOLLOW_DELAY_MS, () => {
    void $.ui.scroll({ in: PANE, to: 'end' }).catch(() => {})
  })
}

async function openPane($: Engine) {
  await $.ui.open({ id: PANE, title: APP_TITLE, rows: PANE_ROWS })
  await patch($, (v) => ({ ...v, isPaneOpen: true }))
  if (pollTimer) {
    // Already live (a bound session polls with the pane closed).
    followEnd($)
    return
  }
  await patch($, (v) => ({ ...v, phase: 'connecting', error: '' }))
  try {
    const res = await callTool($, 'app_get_bootstrap', { paneId, refresh: false })
    await applyPayload($, res)
    await patch($, (v) => ({ ...v, phase: 'ready' }))
    startPolling($)
    if (isOAuthPending(String(res.oauthStatus?.status))) watchOAuth($)
    await offerChannels($)
    followEnd($)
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
    else if (!v.isPaneOpen && !isOAuthPending(v.oauth.status)) await shutdown($)
  } catch (err) {
    await patch($, (v) => ({ ...v, phase: 'failed', error: messageOf(err) }))
  }
}

// Closing the pane hides it; a bound identity stays live for the band and
// for wakeups.
async function paneClosed($: Engine) {
  const v = await patch($, (cur) => ({ ...cur, isPaneOpen: false }))
  if (!v.bound && !isOAuthPending(v.oauth.status)) await shutdown($)
}

async function refresh($: Engine) {
  const v = await read($, view)
  if ((v.stage === 'wait_channel' || v.screen === 'channels') && v.bound) {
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

async function saveConfigToken($: Engine, token: string) {
  const args = classifySlackToken(token) === 'refresh' ? { configRefreshToken: token } : { configToken: token }
  await applyPayload($, await callTool($, 'app_save_app_factory', args))
}

async function submitToken($: Engine, raw: string) {
  const token = raw.trim()
  const kind = classifySlackToken(token)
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
  await saveConfigToken($, token)
  // Step 1 done: step 2 turns to creating, the one thing the token is for.
  await patch($, (v) => ({ ...v, addMode: 'create', notice: '已授权。下一步：填 Bot 英文名。' }))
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

// A Bot added by its token cannot authorize again. Its Slack app gets the
// scopes instead, and the person installs the app once more in the browser.
async function askScopes($: Engine, tool: 'app_check_bot_scopes' | 'app_prepare_bot_scopes', byHand = false) {
  const v = await read($, view)
  if (!v.bound || v.bound.canReauth) return null
  const res = await callTool($, tool, { identityId: v.bound.id, ...(byHand ? { byHand } : {}) })
  const gap = res.boundIdentity?.scopeGap ?? null
  if (JSON.stringify(gap) !== JSON.stringify(v.bound.scopeGap)) {
    await applyPayload($, res)
    // Asks again for what the token could not read.
    if (!gap) void loadPreviews($).catch(() => {})
  }
  return gap
}

async function finishScopes($: Engine) {
  scopeTimer?.cancel()
  scopeTimer = null
  await patch($, (v) => ({ ...v, isScopeOpen: false, notice: '权限已经齐了。' }))
}

// Looks for the new scopes while the person allows or installs the app in the
// browser.
function watchScopes($: Engine, identityId: string) {
  scopeTimer?.cancel()
  let tries = 0
  const timer = $.clock.every(SCOPE_POLL_MS, () => {
    void (async () => {
      tries += 1
      const v = await read($, view)
      if (tries > SCOPE_POLL_TRIES || v.bound?.id !== identityId) {
        timer.cancel()
        if (scopeTimer === timer) scopeTimer = null
        return
      }
      const gap = await askScopes($, 'app_check_bot_scopes')
      if (!gap && scopeTimer === timer) await finishScopes($)
    })().catch(() => {
      // Asked again on the next tick.
    })
  })
  scopeTimer = timer
}

async function openScopePage($: Engine, url: string) {
  const v = await read($, view)
  if (v.bound) watchScopes($, v.bound.id)
  await openUrl($, url)
}

// Has the manager app install the Bot's app again, or, byHand, leaves that to
// the person. Opens the page for what is left to do.
async function prepareScopes($: Engine, byHand = false) {
  await patch($, (v) => ({ ...v, isScopeOpen: true, leavingId: null, leaveHint: '', leaveNeedsAuth: false }))
  const gap = await askScopes($, 'app_prepare_bot_scopes', byHand)
  if (!gap) await finishScopes($)
  else if (gap.pageUrl) await openScopePage($, gap.pageUrl)
}

// The configuration token the repair was missing, then the repair again.
async function giveConfigToken($: Engine, raw: string) {
  const token = raw.trim()
  if (!['refresh', 'access'].includes(classifySlackToken(token))) {
    throw new Error('这不是 Slack 配置令牌。请复制以 xoxe-1- 开头的 Refresh Token。')
  }
  await saveConfigToken($, token)
  await prepareScopes($)
}

async function recheckScopes($: Engine) {
  if (!(await askScopes($, 'app_check_bot_scopes'))) return finishScopes($)
  await patch($, (v) => ({ ...v, notice: '还没检测到新权限，请先在打开的 Slack 页面上完成。' }))
}

// The token Slack shows after the install, when the saved one did not get the
// new scopes. The server refuses another Bot's.
async function replaceToken($: Engine, raw: string) {
  const v = await read($, view)
  if (!v.bound) return
  const token = raw.trim()
  if (classifySlackToken(token) !== 'bot') {
    throw new Error('这不是 Bot Token。请复制页面上以 xoxb- 开头的 Bot User OAuth Token。')
  }
  const res = await callTool($, 'app_add_bot_token', {
    paneId,
    botToken: token,
    name: v.bound.name,
    existingIdentityId: v.bound.id,
  })
  await applyPayload($, res)
  if (!res.boundIdentity?.scopeGap) return finishScopes($)
  await patch($, (cur) => ({ ...cur, notice: '已更新 Token，但它还缺权限。' }))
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

// Step 3 offers a Bot the public channels it can join. A person joins
// channels in Slack itself.
async function offerChannels($: Engine) {
  const v = await read($, view)
  const isPicking = v.screen === 'channels' || v.stage === 'wait_channel'
  if (!isPicking || v.bound?.kind !== 'bot' || v.publicChannels !== null) return
  await loadPublicChannels($).catch(() => {})
}

// Step 3 ends here: the channel picked or just joined opens.
async function pickChannel($: Engine, channelId: string) {
  await patch($, (v) => ({ ...v, screen: 'main', publicChannels: null, joinHint: '', notice: '' }))
  await selectChannel($, channelId)
}

async function setAddMode($: Engine, addMode: 'create' | 'import') {
  await patch($, (v) => ({ ...v, addMode, duplicate: null, conflictId: null, notice: '', error: '' }))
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
  // Joined from step 3: go straight into the channel. Settings stay open.
  if (v.screen !== 'settings') await pickChannel($, channelId)
}

async function selectChannel($: Engine, channelId: string) {
  const v = await read($, view)
  if (!v.bound) return
  await patch($, (cur) => ({ ...cur, channelId, threadTs: null, messages: [], threadMessages: [] }))
  await applyPayload(
    $,
    await callTool($, 'app_select_view', { paneId, identityId: v.bound.id, channelId, threadTs: null, refresh: false }),
  )
  followEnd($)
}

async function openThread($: Engine, threadTs: string) {
  const v = await read($, view)
  if (!v.bound || !v.channelId) return
  const parent = v.messages.find((m) => m.ts === threadTs)
  await patch($, (cur) => ({ ...cur, threadTs, threadMessages: parent ? [parent] : [] }))
  const base = { identityId: v.bound.id, channelId: v.channelId, threadTs }
  await applyPayload($, await callTool($, 'app_select_view', { ...base, paneId, refresh: false }))
  await applyPayload($, await callTool($, 'app_sync_thread', base))
  followEnd($)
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
  followEnd($)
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
  followEnd($)
}

// ---------------------------------------------------------------------------
// Settings: channel mute and star, wakeup rules, the poll interval, unbinding.

type WakeupChange = {
  enabled?: boolean
  triggerOnMention?: boolean
  triggerOnDirectMessage?: boolean
  triggerOnAllMessages?: boolean
  triggerKeywords?: string
  maxAutomatedHops?: number
  cooldownSec?: number
}

type SettingsChange = {
  name?: string
  aliases?: string
  listenScope?: PaneSettings['listenScope']
  pollIntervalSec?: number
  wakeup?: WakeupChange
}

async function showScreen($: Engine, screen: PaneView['screen']) {
  await patch($, (v) => ({
    ...v,
    screen,
    isConfirmingUnbind: false,
    leavingId: null,
    leaveHint: '',
    leaveNeedsAuth: false,
    notice: '',
    error: '',
  }))
  if (screen !== 'settings') return
  await $.ui.scroll({ in: PANE, to: 'start' }).catch(() => {})
  // Also finds what a Bot added before this check lacks.
  void askScopes($, 'app_check_bot_scopes').catch(() => {})
}

async function setChannelMuted($: Engine, channelId: string, muted: boolean) {
  const v = await read($, view)
  if (!v.bound) return
  await applyPayload($, await callTool($, 'app_toggle_mute_channel', { identityId: v.bound.id, channelId, muted }))
}

async function setChannelWatched($: Engine, channelId: string, watched: boolean) {
  const v = await read($, view)
  if (!v.bound) return
  await applyPayload($, await callTool($, 'app_toggle_watch_channel', { identityId: v.bound.id, channelId, watched }))
}

// The first press asks, the second leaves. A person leaves in Slack: their
// login does not ask for the scope that leaving needs.
async function askLeave($: Engine, channelId: string | null) {
  await patch($, (cur) => ({ ...cur, leavingId: channelId, leaveHint: '', leaveNeedsAuth: false }))
}

async function leaveChannel($: Engine, channelId: string) {
  const v = await read($, view)
  if (!v.bound) return
  const res = await callTool($, 'app_leave_channel', { paneId, identityId: v.bound.id, channelId })
  if (!res.left) {
    const hint = !res.missingScope
      ? String(res.apiError || '退出频道失败')
      : v.bound.canReauth
        ? '退出频道需要新的权限。重新授权一次，再点退出。'
        : '这个 Bot 还没有退出频道的权限。补上权限，再点退出。'
    await patch($, (cur) => ({ ...cur, leaveHint: hint, leaveNeedsAuth: Boolean(res.missingScope) }))
    return
  }
  const label = v.channels.find((c) => c.id === channelId)?.label || '频道'
  await applyPayload($, res)
  await patch($, (cur) => ({
    ...cur,
    leavingId: null,
    leaveHint: '',
    leaveNeedsAuth: false,
    publicChannels: null,
    notice: '已退出 ' + label,
  }))
}

// Saves one change. Wakeup rules go whole, so one switch never resets another.
async function saveSettings($: Engine, change: SettingsChange) {
  const v = await read($, view)
  if (!v.bound) return
  const s = v.settings
  const args: PanelToolArgs['app_save_identity_settings'] = { paneId, identityId: v.bound.id }
  if (change.name !== undefined) args.name = change.name
  if (change.aliases !== undefined) args.aliases = change.aliases
  if (change.listenScope) args.listenScope = change.listenScope
  if (change.pollIntervalSec !== undefined) args.pollIntervalSec = change.pollIntervalSec
  if (change.wakeup) {
    args.wakeup = {
      enabled: s.wakeEnabled,
      triggerOnMention: s.onMention,
      triggerOnDirectMessage: v.bound.kind === 'user' && s.onDirectMessage,
      triggerOnAllMessages: s.onAllMessages,
      triggerKeywords: s.keywords,
      maxAutomatedHops: s.maxHops,
      cooldownSec: s.cooldownSec,
      ...change.wakeup,
    }
  }
  await applyPayload($, await callTool($, 'app_save_identity_settings', args))
  await patch($, (cur) => ({ ...cur, notice: '已保存' }))
}

// A whole number within its range, or an error that says the range.
function wholeIn(text: string, min: number, max: number) {
  const value = Number(text.trim())
  if (!text.trim() || !Number.isInteger(value) || value < min || value > max) {
    throw new Error('请输入 ' + min + ' 到 ' + max + ' 之间的整数。')
  }
  return value
}

async function unbindIdentity($: Engine) {
  const v = await read($, view)
  if (!v.bound) return
  const name = v.bound.name
  const res = await callTool($, 'app_unbind_pane_identity', {
    paneId,
    identityId: v.bound.id,
    clearBoundConversation: true,
  })
  await patch($, (cur) => ({
    ...cur,
    screen: 'main',
    isConfirmingUnbind: false,
    leavingId: null,
    leaveHint: '',
    leaveNeedsAuth: false,
    channelId: null,
    threadTs: null,
    messages: [],
    threadMessages: [],
    publicChannels: null,
  }))
  await applyPayload($, res)
  await patch($, (cur) => ({ ...cur, notice: '已解除绑定 @' + name }))
}

// ---------------------------------------------------------------------------
// The look. Surfaces that draw Svg get icons, avatars and soft cards; the
// terminal gets the same content as plain text.

// Drawn as images, so they cannot follow the theme: mid tones that read on
// light and dark alike.
const ICON_STROKE = '#8b919a'
const CARD_FILL = '#8b919a14'
const HOVER_FILL = '#8b919a29'
const SHEET_BORDER = '#8b919a59'
const COMPOSER_BORDER = '#8b919a4d'
const BAR_BORDER = '#8b919a1f'
const ACCENT = '#2f7cf6'
const STAR_FILL = '#e8a33d'
const AVATAR_FILLS = ['#4a7fd6', '#7c5cdb', '#d9733b', '#1e9e6a', '#d2507a', '#2a9da3', '#b7862b', '#5b6bc6']
// A message within this many seconds of the one before, by the same author,
// joins its group: no second avatar or name line.
const GROUP_SECONDS = 300

const ICONS = {
  panelOpen: '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M10 2.5v11"/><path d="M7 6.5 5.5 8 7 9.5"/>',
  panelClose: '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M10 2.5v11"/><path d="M5.5 6.5 7 8 5.5 9.5"/>',
  refresh: '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/>',
  back: '<path d="M9.5 4 5.5 8l4 4"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  settings: '<path d="M2.5 4.5h7M12.5 4.5h1M2.5 11.5h1M6.5 11.5h7"/><circle cx="11" cy="4.5" r="1.5"/><circle cx="5" cy="11.5" r="1.5"/>',
  star: '<path d="M8 2.3l1.75 3.6 3.95.55-2.86 2.77.68 3.93L8 11.3l-3.52 1.85.68-3.93L2.3 6.45l3.95-.55z"/>',
  bell: '<path d="M4 11.5V7.2a4 4 0 0 1 8 0v4.3l1 1H3z"/><path d="M6.6 14a1.5 1.5 0 0 0 2.8 0"/>',
  bellOff: '<path d="M4 11.5V7.2a4 4 0 0 1 8 0v4.3l1 1H3z"/><path d="M6.6 14a1.5 1.5 0 0 0 2.8 0"/><path d="M2.5 2.5l11 11"/>',
  reply: '<path d="M6 4 2.5 7.5 6 11"/><path d="M2.5 7.5H9a4.5 4.5 0 0 1 4.5 4.5v.5"/>',
  file: '<path d="M4 1.5h5l3 3v10H4z"/><path d="M9 1.5v3h3"/>',
  leave: '<path d="M6.5 2.5h-3v11h3"/><path d="M10 5l3 3-3 3"/><path d="M13 8H6.5"/>',
} as const
type IconName = keyof typeof ICONS

function iconSource(name: IconName, size: number, stroke = ICON_STROKE, fill = 'none') {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size +
    '" viewBox="0 0 16 16" fill="' + fill + '" stroke="' + stroke +
    '" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + '</svg>'
  )
}

// A switch drawn as the desktop's own: a blue track with the knob right when
// on, a grey one with the knob left when off.
function switchSource(isOn: boolean) {
  const track = isOn ? '<rect width="28" height="16" rx="8" fill="' + ACCENT + '"/>' : '<rect width="28" height="16" rx="8" fill="#8b919a" fill-opacity=".45"/>'
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="16" viewBox="0 0 28 16">' + track +
    '<circle cx="' + (isOn ? 20 : 8) + '" cy="8" r="6" fill="#fff"/></svg>'
  )
}

function escapeXml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// The color follows the name, so one identity has one color in the header
// and in the list, whichever Slack id a message carries.
function avatarSource(name: string) {
  const seed = name.replace(/^[@#]/, '').trim().toLowerCase()
  let hash = 0
  for (const ch of seed) hash = (hash * 31 + (ch.codePointAt(0) || 0)) >>> 0
  const fill = AVATAR_FILLS[hash % AVATAR_FILLS.length]
  const initial = escapeXml((Array.from(name.replace(/^[@#]/, '').trim())[0] || '?').toUpperCase())
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">' +
    '<rect width="28" height="28" rx="7" fill="' + fill + '"/>' +
    '<text x="14" y="18.6" text-anchor="middle" fill="#fff" font-size="13" font-weight="600" ' +
    'font-family="-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'PingFang SC\',sans-serif">' + initial + '</text></svg>'
  )
}

const SPACER_SOURCE = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="1" viewBox="0 0 28 1"></svg>'

type Ui = ElementTable

// The terminal's table may still carry Svg, drawn as nothing: ask by surface.
function isRichSurface(surface: string) {
  return surface !== 'terminal'
}

// The spacing and card style of a surface: none on the terminal, where every
// row counts.
type Look = {
  isRich: boolean
  // The pane's toolbar: a soft rounded bar that sets it apart from the list.
  bar: BoxProps
  gap: Space
  card: BoxProps
  sheet: BoxProps
  // The page at least as tall as the pane, so the reply field sits at its foot.
  // Set per drawing: it needs the pane's rows and seat.
  page: BoxProps
  // The message list takes the room left, so the reply field sits at the
  // foot; the messages themselves start at the top, under the channel.
  fill: BoxProps
}

function lookOf(ui: Ui, isRich: boolean): Look {
  if (!isRich || !('Svg' in ui)) return { isRich: false, bar: {}, gap: 0, card: {}, sheet: {}, page: {}, fill: {} }
  return {
    isRich: true,
    bar: { backgroundColor: CARD_FILL, borderStyle: 'round', borderColor: BAR_BORDER, paddingX: 'sm', paddingY: 'xs' },
    gap: 'sm',
    card: { backgroundColor: CARD_FILL, padding: 'sm', gap: 'xs' },
    // The thread: a framed layer over the channel.
    sheet: { borderStyle: 'round', borderColor: SHEET_BORDER, padding: 'sm', gap: 'xs' },
    page: {},
    fill: { flexGrow: 1 },
  }
}

// A square icon control; the terminal draws its short label instead.
function iconButton(ui: Ui, isRich: boolean, key: string, icon: IconName, label: string, short: string, onPress: () => void) {
  return sourceButton(ui, isRich, key, iconSource(icon, 16), label, short, onPress)
}

function sourceButton(ui: Ui, isRich: boolean, key: string, source: string, label: string, short: string, onPress: () => void) {
  const { Box, Button } = ui
  if (!isRich || !('Svg' in ui)) return <Button key={key} plain label={short} onPress={onPress} />
  const { Svg } = ui
  return (
    <Button key={key} plain label={label} onPress={onPress}>
      <Box key={key + '-face'} padding="xs" hover={{ backgroundColor: HOVER_FILL }}>
        <Svg source={source} alt={label} width={16} height={16} />
      </Box>
    </Button>
  )
}

// One setting that is on or off: its name and a line on what it does, and a
// switch. The whole row is the control.
function switchRow(ui: Ui, isRich: boolean, key: string, label: string, hint: string, isOn: boolean, onPress: () => void) {
  const { Box, Text, Button } = ui
  if (!isRich || !('Svg' in ui)) {
    return <Button key={key} plain label={(isOn ? '[开] ' : '[关] ') + label} onPress={onPress} />
  }
  const { Svg } = ui
  return (
    <Button key={key} plain label={label + (isOn ? '：开' : '：关')} onPress={onPress}>
      <Box key={key + '-face'} flexDirection="row" alignItems="center" gap="sm" paddingY="xs" hover={{ backgroundColor: HOVER_FILL }}>
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
          <Text>{label}</Text>
          {hint ? <Text size="caption" dimColor>{hint}</Text> : null}
        </Box>
        <Svg source={switchSource(isOn)} alt={isOn ? '开' : '关'} width={28} height={16} />
      </Box>
    </Button>
  )
}

// A joined channel with its star, its bell and a way out: a muted channel is
// drawn dim.
function channelRow(ui: Ui, isRich: boolean, c: PaneChannel, onWatch: () => void, onMute: () => void, onLeave: () => void) {
  const { Box, Text } = ui
  const star = c.isWatched
    ? sourceButton(ui, isRich, 'watch-' + c.id, iconSource('star', 16, STAR_FILL, STAR_FILL), '取消星标 ' + c.label, '★', onWatch)
    : iconButton(ui, isRich, 'watch-' + c.id, 'star', '加星标 ' + c.label, '☆', onWatch)
  const bell = c.isMuted
    ? iconButton(ui, isRich, 'mute-' + c.id, 'bellOff', '取消静音 ' + c.label, '已静音', onMute)
    : iconButton(ui, isRich, 'mute-' + c.id, 'bell', '静音 ' + c.label, '静音', onMute)
  return (
    <Box key={'chan-' + c.id} flexDirection="row" alignItems="center" gap="xs">
      <Box flexGrow={1} flexShrink={1} minWidth={0}>
        <Text dimColor={c.isMuted} wrap="truncate-end">
          {c.label + (c.isMuted ? '（已静音）' : '')}
        </Text>
      </Box>
      {star}
      {bell}
      {iconButton(ui, isRich, 'leave-' + c.id, 'leave', '退出 ' + c.label, '退出', onLeave)}
    </Box>
  )
}

// The status of the binding: a colored dot and a short line, for the band,
// the pane header and the minimized pane.
function statusOf(v: PaneView): { color: string; detail: string } {
  if (isOAuthPending(v.oauth.status)) return { color: 'warning', detail: '等待浏览器授权' }
  if (v.bound) {
    const who = '@' + v.bound.name
    if (v.bound.authNotice) return { color: 'warning', detail: who + ' · 需要重新授权' }
    return { color: 'success', detail: who + (v.bound.team ? ' · ' + v.bound.team : '') }
  }
  if (v.phase === 'connecting') return { color: 'inactive', detail: '正在读取绑定' }
  if (v.phase === 'failed') return { color: 'error', detail: '连接失败' }
  return { color: 'inactive', detail: '未绑定身份' }
}

function startsGroup(before: PaneMessage | undefined, current: PaneMessage) {
  if (!before) return true
  return before.authorId !== current.authorId || Number(current.ts) - Number(before.ts) > GROUP_SECONDS
}

// What a drawing needs to show files: the thumbnails it may draw, and the
// presses.
type Attachments = {
  pictures: Map<string, string>
  // The message under which to say that previews lack a scope.
  scopeNoteTs: string
  open: (url: string) => void
  grant: Grant
}

// How the bound identity gets that scope; run is null while it is under way.
type Grant = { note: string; label: string; run: (() => void) | null }

// Fits the thumbnail in IMAGE_COLUMNS columns; a row is about twice as tall
// as a column is wide.
function imageRows(f: PaneFile) {
  const ratio = f.width > 0 && f.height > 0 ? f.height / f.width : 0.75
  return Math.max(3, Math.min(16, Math.round((IMAGE_COLUMNS * ratio) / 2.2)))
}

function attachmentsOf(v: PaneView, list: PaneMessage[], grant: Grant, open: (url: string) => void): Attachments {
  const pictures = new Map<string, string>()
  let budget = PREVIEW_BUDGET
  let scopeNoteTs = ''
  for (const m of [...list].reverse()) {
    for (const f of m.files) {
      if (!f.isImage || !v.bound) continue
      const p = previewCache.get(boundStamp + ':' + f.id)
      if (p === 'missing_scope' && !scopeNoteTs) scopeNoteTs = m.ts
      if (p && typeof p === 'object' && pictures.size < PREVIEW_LIMIT && p.bytes <= budget) {
        pictures.set(f.id, p.png)
        budget -= p.bytes
      }
    }
  }
  return { pictures, scopeNoteTs, open, grant }
}

function fileRows(ui: Ui, isRich: boolean, m: PaneMessage, att: Attachments) {
  if (m.files.length === 0) return null
  const { Box, Text, Button, Image } = ui
  const hasSvg = isRich && 'Svg' in ui
  const rows = m.files.map((f) => {
    const label = f.name + (f.detail ? ' · ' + f.detail : '')
    const open = f.permalink ? () => att.open(f.permalink) : null
    const png = isRich ? att.pictures.get(f.id) : undefined
    if (png) {
      const picture = <Image key={'img-' + m.ts + '-' + f.id} source={{ png }} columns={IMAGE_COLUMNS} rows={imageRows(f)} alt={'[图片] ' + label} />
      return (
        <Box key={'file-' + m.ts + '-' + f.id} flexDirection="row">
          {open ? (
            <Button key={'file-open-' + m.ts + '-' + f.id} plain label={'在浏览器中打开 ' + f.name} onPress={open}>
              {picture}
            </Button>
          ) : (
            picture
          )}
        </Box>
      )
    }
    if (!hasSvg) {
      return open ? (
        <Button key={'file-' + m.ts + '-' + f.id} plain label={'📎 ' + label} onPress={open} />
      ) : (
        <Text key={'file-' + m.ts + '-' + f.id} dimColor wrap="truncate-end">{'📎 ' + label}</Text>
      )
    }
    const { Svg } = ui as Extract<Ui, { Svg: unknown }>
    const face = (
      <Box key={'file-face-' + m.ts + '-' + f.id} flexDirection="row" gap="xs" alignItems="center" paddingX="xs" paddingY="xs" hover={open ? { backgroundColor: HOVER_FILL } : undefined}>
        <Svg source={iconSource('file', 14)} alt="附件" width={14} height={14} />
        <Text size="footnote" color={open ? 'suggestion' : undefined} dimColor={!open} wrap="truncate-end">{label}</Text>
      </Box>
    )
    return (
      <Box key={'file-' + m.ts + '-' + f.id} flexDirection="row">
        {open ? (
          <Button key={'file-open-' + m.ts + '-' + f.id} plain label={'在浏览器中打开 ' + f.name} onPress={open}>
            {face}
          </Button>
        ) : (
          face
        )}
      </Box>
    )
  })
  const note =
    att.scopeNoteTs === m.ts ? (
      <Box key={'file-scope-' + m.ts} flexDirection="row" gap="xs" alignItems="center" flexWrap="wrap">
        <Text size="caption" dimColor>
          {att.grant.note}
        </Text>
        {att.grant.run ? <Button key={'file-reauth-' + m.ts} plain label={att.grant.label} onPress={att.grant.run} /> : null}
      </Box>
    ) : null
  return (
    <Box key={'files-' + m.ts} flexDirection="column" gap="xs">
      {rows}
      {note}
    </Box>
  )
}

function messageRow(ui: Ui, isRich: boolean, m: PaneMessage, before: PaneMessage | undefined, onThread: ((ts: string) => void) | null, att: Attachments) {
  const { Box, Text, Button } = ui
  const isStart = startsGroup(before, m)
  const head = isStart ? (
    <Box flexDirection="row" gap="xs" alignItems="flex-end">
      <Text weight="semibold">{m.author}</Text>
      <Text size="caption" dimColor>{m.time}</Text>
    </Box>
  ) : null
  if (!isRich || !('Svg' in ui)) {
    return (
      <Box key={'m-' + m.ts} flexDirection="column">
        {head}
        {m.text ? <Text wrap="wrap">{m.text}</Text> : null}
        {fileRows(ui, isRich, m, att)}
        {onThread && m.replies > 0 ? (
          <Button key={'thread-' + m.ts} plain label={'↳ ' + m.replies + ' 条回复'} onPress={() => onThread(m.ts)} />
        ) : null}
      </Box>
    )
  }
  const { Svg } = ui
  return (
    <Box key={'m-' + m.ts} flexDirection="row" alignItems="flex-start" gap="sm" marginTop={isStart && before ? 'sm' : 0}>
      <Svg source={isStart ? avatarSource(m.author) : SPACER_SOURCE} alt={m.author} width={28} height={isStart ? 28 : 1} />
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
        {head}
        {m.text ? <Text wrap="wrap">{m.text}</Text> : null}
        {fileRows(ui, isRich, m, att)}
        {onThread && m.replies > 0 ? (
          // A row holder keeps the button, and its hover, to the icon and text.
          <Box flexDirection="row">
            <Button key={'thread-' + m.ts} plain label={m.replies + ' 条回复'} onPress={() => onThread(m.ts)}>
              <Box key={'thread-face-' + m.ts} flexDirection="row" gap="xs" alignItems="center" paddingX="xs" paddingY="xs" hover={{ backgroundColor: HOVER_FILL }}>
                <Svg source={iconSource('reply', 14)} alt="回复" width={14} height={14} />
                <Text size="footnote" color="suggestion">{m.replies + ' 条回复'}</Text>
              </Box>
            </Button>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}

function sectionTitle(ui: Ui, text: string) {
  const { Text } = ui
  return (
    <Text size="footnote" weight="semibold" dimColor>
      {text}
    </Text>
  )
}

// A setup step's heading: its number and name, and a quiet note after them.
function stepTitle(ui: Ui, n: number, text: string, note = '') {
  const { Box, Text } = ui
  return (
    <Box flexDirection="row" gap="xs" alignItems="center">
      <Text size="footnote" weight="semibold">{n + '. ' + text}</Text>
      {note ? <Text size="caption" dimColor>{note}</Text> : null}
    </Box>
  )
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

  // The row above the prompt: a dot for the binding's state, who is bound
  // (cut with an ellipsis when narrow), and an icon that opens or hides the pane.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const ui = $.ui.resolve(e)
    const isRich = isRichSurface(e.surface)
    const { Box, Text } = ui
    const v = await read($, view)
    const s = statusOf(v)
    const toggle = v.isPaneOpen
      ? iconButton(ui, isRich, 'slack-pane-hide', 'panelClose', '收起 Slack 面板', '收起', async () => {
          // A plugin's own close does not reach its own ui.close hook.
          await $.ui.close({ id: PANE }).catch(() => {})
          await paneClosed($).catch(() => {})
        })
      : iconButton(ui, isRich, 'slack-pane-open', 'panelOpen', '打开 Slack 面板', '打开', () => {
          void (openOnSession ? openOnSession() : openPane($))
        })
    return (
      <Box flexDirection="row" flexWrap="nowrap" alignItems="center" gap="xs">
        <Text color={s.color}>●</Text>
        <Text weight="semibold">Slack</Text>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text color={s.color === 'inactive' ? undefined : s.color} dimColor={s.color === 'inactive'} wrap="truncate-end" maxLines={1}>
            {s.detail}
          </Text>
        </Box>
        {toggle}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button, Input, Select } = ui
    const isRich = isRichSurface(e.surface)
    const base = lookOf(ui, isRich)
    // In a side seat the page fills the rows the pane gives, less one for
    // rounding, so the reply field sits at the foot. Inline above the prompt
    // the pane keeps to its content.
    const bodyRows = e.props.scroll.bodyRows
    const fillsSeat = base.isRich && (e.props.placement === 'dock' || e.props.placement === 'full')
    const look: Look = fillsSeat && bodyRows >= 6 && bodyRows <= 400 ? { ...base, page: { minHeight: bodyRows - 1 } } : base
    const v = await read($, view)
    const s = statusOf(v)

    // Minimized on the desktop app: one glance, no controls.
    if (e.props.placement === 'widget') {
      const latest = (v.threadTs ? v.threadMessages : v.messages).at(-1)
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap="xs">
            <Text color={s.color}>●</Text>
            <Text weight="semibold" wrap="truncate-end">{'Slack · ' + s.detail}</Text>
          </Box>
          {latest ? <Text dimColor wrap="truncate-end">{latest.author + '：' + messageLine(latest)}</Text> : null}
        </Box>
      )
    }
    const press = (work: () => Promise<void>) => () => {
      void act($, work)
    }

    // The header is a toolbar, not a message: a soft rounded bar with no
    // avatar. Its title is where you are (the channel, or a switch among the
    // channels when there are several); its small line is who you are, after
    // a dot for the binding's state.
    const current = v.channels.find((c) => c.id === v.channelId)
    const isInChannel = Boolean(v.bound && v.stage === 'active' && current)
    const kind = v.bound ? (v.bound.kind === 'bot' ? 'Bot' : '真人账号') + (v.bound.team ? ' · ' + v.bound.team : '') : ''
    const title = isInChannel && current ? current.label : v.bound ? v.bound.name : APP_TITLE
    const caption = v.bound ? (isInChannel ? v.bound.name + ' · ' + kind : kind) : s.detail
    const channelSwitch =
      isInChannel && v.channels.length > 1 ? (
        <Box flexDirection="row">
          <Select
            key="channel"
            options={v.channels.map((c) => ({ value: c.id, label: c.unread ? c.label + ' · ' + c.unread : c.label }))}
            value={v.channelId ?? undefined}
            onSelect={(id) => {
              void act($, () => selectChannel($, id))
            }}
          />
        </Box>
      ) : null
    const header = (
      <Box flexDirection="row" alignItems="center" gap="sm" {...look.bar}>
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
          {channelSwitch ?? <Text weight="semibold" wrap="truncate-end">{title}</Text>}
          <Box flexDirection="row" gap="xs" alignItems="center">
            <Text size="caption" color={s.color}>●</Text>
            <Box flexShrink={1} minWidth={0}>
              <Text size="caption" dimColor wrap="truncate-end">{caption}</Text>
            </Box>
          </Box>
        </Box>
        {v.busy ? <Text size="caption" dimColor>同步中…</Text> : null}
        {iconButton(ui, isRich, 'refresh', 'refresh', '刷新', '刷新', press(() => refresh($)))}
        {v.bound ? iconButton(ui, isRich, 'settings', 'settings', '设置', '设置', press(() => showScreen($, 'settings'))) : null}
      </Box>
    )

    const status =
      v.error || v.notice ? (
        <Box flexDirection="column">
          {v.error ? <Text color="error">{'⚠ ' + v.error}</Text> : null}
          {v.notice ? <Text color="success">{'✓ ' + v.notice}</Text> : null}
        </Box>
      ) : null

    if (v.phase === 'connecting' || v.phase === 'closed') {
      return (
        <Box flexDirection="column" gap={look.gap}>
          {header}
          <Text dimColor>正在连接 Slack Sidebar…</Text>
          {status}
        </Box>
      )
    }

    if (v.phase === 'failed') {
      return (
        <Box flexDirection="column" gap={look.gap}>
          {header}
          {status}
          <Button key="retry" variant="primary" label="重试" onPress={press(() => refresh($))} />
        </Box>
      )
    }

    const isAuthorizing = isOAuthPending(v.oauth.status)
    const waiting = isAuthorizing ? (
      <Box flexDirection="column" {...look.card}>
        <Text>已在系统默认浏览器打开 Slack 授权页。授权完成后，这里会自动刷新。</Text>
        <Box flexDirection="row" gap="sm" flexWrap="wrap">
          {v.oauth.url ? (
            <Button key="reopen" label="重新打开授权页" onPress={press(() => openUrl($, v.oauth.url))} />
          ) : null}
          <Button key="cancel" plain dimColor label="取消授权" onPress={press(() => cancelLogin($))} />
        </Box>
      </Box>
    ) : null

    // What a Bot added by its token cannot do yet, and the one thing left to
    // the person: allowing the manager app, which installs the Bot's app again.
    const scopeCard = (gap: PaneScopeGap | null, canClose: boolean) => {
      if (!gap) return null
      // The person installs the app on its own page.
      const isByHand = gap.step === 'reinstall' || gap.step === 'manual'
      const isWaiting = isByHand || gap.step === 'allow'
      const body = {
        found: '其他功能照常能用。插件会用一个管理应用接管它的 Slack 应用，再替你重新安装。第一次要在 Slack 点一次 Allow。',
        allow: '在打开的页面点 Allow，剩下的由插件完成，这里会自动检测。以后给别的 Bot 补权限，不用再点 Allow。',
        token: '打开 Slack 应用页面，在底部 Your App Configuration Tokens 点 Generate Token，复制 Refresh Token（xoxe-1- 开头）。',
        reinstall: '权限已经加到它的 Slack 应用。在打开的页面点 Reinstall to Workspace 并同意，这里会自动检测。',
        manual: '在打开的页面找到 Bot Token Scopes，加上 ' + gap.missing.join('、') + '，再点 Reinstall to Workspace。这里会自动检测。',
      }[gap.step]
      return (
        <Box key="scope-card" flexDirection="column" {...look.card}>
          <Text color="warning">{'这个 Bot 还不能' + gap.uses.join('、') + '。'}</Text>
          {gap.note ? <Text>{gap.note}</Text> : null}
          <Text size="footnote" dimColor={gap.step === 'found'}>{body}</Text>
          {gap.step === 'found' || gap.step === 'allow' ? (
            <Text size="footnote" dimColor>接管不能撤销。归管理应用管的 Bot 共用 Slack 的请求限额。</Text>
          ) : null}
          <Box flexDirection="row" gap="sm" flexWrap="wrap">
            {isByHand ? (
              <Button key="scope-page" variant="primary" label="打开应用页面" onPress={press(() => openScopePage($, gap.pageUrl))} />
            ) : gap.step === 'token' ? (
              <Button key="scope-config" label="打开 Slack 应用页面" onPress={press(() => openUrl($, SLACK_APPS_URL))} />
            ) : (
              <Button
                key="scope-prepare"
                variant="primary"
                label={gap.step === 'allow' ? '重新打开授权页' : '补上权限'}
                onPress={press(() => prepareScopes($))}
              />
            )}
            {isWaiting ? <Button key="scope-check" label="立即检测" onPress={press(() => recheckScopes($))} /> : null}
            <Button
              key={isByHand ? 'scope-by-plugin' : 'scope-by-hand'}
              plain
              dimColor
              label={isByHand ? '让插件重装' : '不接管，自己重装'}
              onPress={press(() => prepareScopes($, !isByHand))}
            />
            {canClose ? (
              <Button key="scope-close" plain dimColor label="关闭" onPress={press(() => patch($, (cur) => ({ ...cur, isScopeOpen: false })).then(() => {}))} />
            ) : null}
          </Box>
          {gap.step === 'token' ? (
            <Box flexDirection="column" gap="xs">
              <Button
                key="scope-config-paste"
                variant="primary"
                label="从剪贴板读取令牌并继续"
                onPress={press(async () => giveConfigToken($, await readClipboard($)))}
              />
              <Input
                key={'scope-config-token-' + v.formKey}
                placeholder="读不到剪贴板时，把令牌粘贴到这里"
                submitLabel="提交"
                onSubmit={(text) => {
                  if (text.trim()) void act($, () => withFreshForm($, () => giveConfigToken($, text)))
                }}
              />
            </Box>
          ) : null}
          {isByHand ? (
            <Box flexDirection="column" gap="xs">
              <Text size="caption" dimColor>装完还没检测到，就复制页面上的 Bot User OAuth Token，再点下面的按钮。</Text>
              <Button key="scope-paste" label="从剪贴板读取新 Token" onPress={press(async () => replaceToken($, await readClipboard($)))} />
              <Input
                key={'scope-token-' + v.formKey}
                placeholder="读不到剪贴板时，把 xoxb- 开头的令牌粘贴到这里"
                submitLabel="更新"
                onSubmit={(text) => {
                  if (text.trim()) void act($, () => withFreshForm($, () => replaceToken($, text)))
                }}
              />
            </Box>
          ) : null}
        </Box>
      )
    }

    // The settings of the bound identity, in place of the conversation.
    if (v.screen === 'settings' && v.bound) {
      const me = v.bound
      const st = v.settings
      const save = (change: SettingsChange) => press(() => saveSettings($, change))
      const field = (key: string, label: string, value: string, placeholder: string, apply: (text: string) => SettingsChange) => (
        <Input
          key={key + '-' + v.formKey}
          label={label}
          value={value}
          placeholder={placeholder}
          submitLabel="保存"
          onSubmit={(text) => {
            void act($, () => saveSettings($, apply(text)))
          }}
        />
      )
      const wakeOff = !st.wakeEnabled
      // Under a channel whose leave button was pressed: a Bot confirms, a
      // person is told how to leave in Slack.
      const leaveConfirm = (c: PaneChannel) =>
        me.kind === 'bot' ? (
          <Box key={'leave-confirm-' + c.id} flexDirection="column" gap="xs">
            <Text color="warning">{'退出 ' + c.label + '？@' + me.name + ' 会离开这个频道，之后不再收到这里的消息。'}</Text>
            {v.leaveHint ? <Text color="error">{v.leaveHint}</Text> : null}
            <Box flexDirection="row" gap="sm" flexWrap="wrap">
              {v.leaveNeedsAuth ? (
                me.canReauth ? (
                  <Button key="leave-reauth" variant="primary" label="重新授权" onPress={press(() => reauthIdentity($, me.id))} />
                ) : (
                  <Button key="leave-scopes" variant="primary" label="补上权限" onPress={press(() => prepareScopes($))} />
                )
              ) : (
                <Button key="leave-confirm" variant="primary" label="确认退出" onPress={press(() => leaveChannel($, c.id))} />
              )}
              <Button key="leave-cancel" plain dimColor label="取消" onPress={press(() => askLeave($, null))} />
            </Box>
          </Box>
        ) : (
          <Box key={'leave-confirm-' + c.id} flexDirection="column" gap="xs">
            <Text>{'真人账号要在 Slack 里退出：在 ' + c.label + ' 里发送 /leave。'}</Text>
            <Button key="leave-cancel" plain dimColor label="知道了" onPress={press(() => askLeave($, null))} />
          </Box>
        )
      return (
        <Box flexDirection="column" gap={look.gap}>
          <Box flexDirection="row" alignItems="center" gap="xs" {...look.bar}>
            {iconButton(ui, isRich, 'settings-back', 'back', '返回', '返回', press(() => showScreen($, 'main')))}
            <Text weight="semibold">设置</Text>
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text size="caption" dimColor wrap="truncate-end">{me.label}</Text>
            </Box>
            {v.busy ? <Text size="caption" dimColor>保存中…</Text> : null}
          </Box>
          {status}
          {scopeCard(me.scopeGap, false)}

          <Box flexDirection="column" {...look.card}>
            {sectionTitle(ui, '频道')}
            <Text size="caption" dimColor>☆ 星标：置顶并始终监听。静音：不再唤醒这个对话。</Text>
            {v.channels.length === 0 ? <Text dimColor>还没有加入频道。</Text> : null}
            {v.channels.flatMap((c) => [
              channelRow(
                ui,
                isRich,
                c,
                press(() => setChannelWatched($, c.id, !c.isWatched)),
                press(() => setChannelMuted($, c.id, !c.isMuted)),
                press(() => askLeave($, v.leavingId === c.id ? null : c.id)),
              ),
              v.leavingId === c.id ? leaveConfirm(c) : null,
            ])}
            {me.kind === 'bot' ? (
              v.publicChannels === null ? (
                <Button key="settings-list-public" label="加入公开频道" onPress={press(() => loadPublicChannels($))} />
              ) : (
                <Box key="settings-public" flexDirection="column" gap="xs">
                  <Text size="footnote" dimColor>
                    {v.publicChannels.length === 0 ? '没有可加入的公开频道。' : '选一个公开频道加入：'}
                  </Text>
                  {v.publicChannels.map((c) => (
                    <Button key={'settings-join-' + c.id} label={'加入 ' + c.label} onPress={press(() => joinChannel($, c.id))} />
                  ))}
                </Box>
              )
            ) : null}
            {v.joinHint ? <Text color="warning">{v.joinHint}</Text> : null}
          </Box>

          <Box flexDirection="column" {...look.card}>
            {sectionTitle(ui, '唤醒')}
            {switchRow(ui, isRich, 'wake-enabled', '收到消息时唤醒这个对话', '关掉后只收消息，不提醒 Claude', st.wakeEnabled, save({ wakeup: { enabled: !st.wakeEnabled } }))}
            <Select
              key="listen-scope"
              options={[
                { value: 'all_joined', label: '监听全部已加入、未静音的频道' },
                { value: 'active_only', label: '只监听当前频道和星标频道' },
              ]}
              value={st.listenScope}
              onSelect={(scope) => {
                void act($, () => saveSettings($, { listenScope: scope === 'active_only' ? 'active_only' : 'all_joined' }))
              }}
            />
            {switchRow(ui, isRich, 'wake-mention', '被 @' + me.name + ' 时唤醒', '也匹配下面填的别名', st.onMention, save({ wakeup: { triggerOnMention: !st.onMention } }))}
            {me.kind === 'user'
              ? switchRow(ui, isRich, 'wake-dm', '收到私信时唤醒', '私信不用 @ 也会唤醒', st.onDirectMessage, save({ wakeup: { triggerOnDirectMessage: !st.onDirectMessage } }))
              : null}
            {switchRow(ui, isRich, 'wake-all', '频道里每条消息都唤醒', '多个 Bot 同在一个频道时不建议打开', st.onAllMessages, save({ wakeup: { triggerOnAllMessages: !st.onAllMessages } }))}
            {wakeOff ? <Text size="caption" color="warning">唤醒已关闭，上面的规则暂时不生效。</Text> : null}
          </Box>

          <Box flexDirection="column" {...look.card}>
            {sectionTitle(ui, '高级')}
            {field('set-aliases', '@ 别名', st.aliases, '逗号分隔，例如 pm, 主控', (text) => ({ aliases: text.trim() }))}
            {field('set-keywords', '触发关键词', st.keywords, '逗号分隔，留空表示不限', (text) => ({ wakeup: { triggerKeywords: text.trim() } }))}
            {field('set-hops', '防互 @ 熔断跳数', String(st.maxHops), '0 到 100', (text) => ({ wakeup: { maxAutomatedHops: wholeIn(text, 0, 100) } }))}
            {field('set-cooldown', '同频道冷却（秒）', String(st.cooldownSec), '0 到 3600', (text) => ({ wakeup: { cooldownSec: wholeIn(text, 0, 3600) } }))}
            {field('set-poll', '消息轮询间隔（秒）', String(st.pollSec), '3 到 60，所有身份共用', (text) => ({ pollIntervalSec: wholeIn(text, 3, 60) }))}
          </Box>

          <Box flexDirection="column" {...look.card}>
            {sectionTitle(ui, '身份')}
            {v.isConfirmingUnbind ? (
              <Box flexDirection="column" gap="xs">
                <Text color="warning">{'解除后，这个对话不再收到 @' + me.name + ' 的消息和唤醒。'}</Text>
                <Box flexDirection="row" gap="sm" flexWrap="wrap">
                  <Button key="unbind-confirm" variant="primary" label="确认解除绑定" onPress={press(() => unbindIdentity($))} />
                  <Button
                    key="unbind-cancel"
                    plain
                    dimColor
                    label="取消"
                    onPress={press(() => patch($, (cur) => ({ ...cur, isConfirmingUnbind: false })).then(() => {}))}
                  />
                </Box>
              </Box>
            ) : (
              <Box flexDirection="column" gap="xs">
                {me.canReauth && !isAuthorizing ? (
                  <Button key="set-reauth" label="重新授权" onPress={press(() => reauthIdentity($, me.id))} />
                ) : null}
                <Text size="caption" dimColor>解除后可以重新选择或创建身份。身份本身不会被删除。</Text>
                <Button
                  key="unbind"
                  label="解除绑定"
                  onPress={press(() => patch($, (cur) => ({ ...cur, isConfirmingUnbind: true })).then(() => {}))}
                />
              </Box>
            )}
          </Box>
        </Box>
      )
    }

    if (v.stage === 'unbound' || !v.bound) {
      // Setup in three steps: 1 authorize the config token, 2 create a Bot or
      // bring in an identity that exists, 3 pick its channel. Step 3 opens by
      // itself once step 2 binds one.
      const duplicate = v.duplicate
      const mode = v.addMode ?? (v.identities.length > 0 ? 'import' : 'create')
      const step1 = (
        <Box flexDirection="column" {...look.card}>
          {stepTitle(ui, 1, '授权配置令牌', v.factory.isReady ? '已完成' : '新建 Bot 才需要')}
          {v.factory.isReady ? (
            <Box flexDirection="row" gap="xs" alignItems="center">
              <Text size="footnote" dimColor wrap="truncate-end">
                {'已授权' + (v.factory.masked ? '（' + v.factory.masked + '）' : '')}
              </Text>
              <Button key="factory-clear" plain dimColor label="更换" onPress={press(() => clearFactory($))} />
            </Box>
          ) : (
            <Box flexDirection="column" gap="xs">
              <Text size="footnote" dimColor>
                授权一次 Slack 配置令牌，以后只填英文名就能新建 Bot。只导入已有身份或登录真人账号，可以跳过这一步。
              </Text>
              <Button key="factory-open" label="打开 Slack 获取配置令牌" onPress={press(() => openUrl($, SLACK_APPS_URL))} />
              <Text size="footnote" dimColor>
                在页面底部 Your App Configuration Tokens 点 Generate Token，复制 Refresh Token（xoxe-1- 开头）。
              </Text>
              <Button key="factory-paste" variant="primary" label="从剪贴板读取令牌" onPress={press(() => pasteToken($))} />
              <Input
                key={'factory-token-' + v.formKey}
                placeholder="读不到剪贴板时，把令牌粘贴到这里"
                submitLabel="提交"
                onSubmit={(text) => {
                  if (text.trim()) void act($, () => withFreshForm($, () => submitToken($, text)))
                }}
              />
              <Text size="caption" dimColor>令牌只交给本机的插件服务，不会发到对话里。粘贴到输入框时，令牌会显示在面板上。</Text>
            </Box>
          )}
          {v.factory.notice ? <Text color="warning">{v.factory.notice}</Text> : null}
        </Box>
      )
      const createPart = v.factory.isReady ? (
        <Box flexDirection="column" gap="xs">
          <Input
            key={'bot-name-' + v.formKey}
            placeholder="Bot 英文名称，例如 PM、Lead、Coder"
            submitLabel="创建并授权"
            onSubmit={(text) => {
              const name = text.trim()
              if (name) void act($, () => createBot($, name, false))
            }}
          />
          <Text size="caption" dimColor>创建后会在系统默认浏览器打开 Slack 授权页。</Text>
          {duplicate ? (
            <Box flexDirection="column" gap="xs">
              <Text>{'身份池里已有同名 Bot @' + duplicate.name + '。建议直接复用。'}</Text>
              <Box flexDirection="row" gap="sm" flexWrap="wrap">
                {duplicate.existing ? (
                  <Button
                    key="dup-reuse"
                    variant="primary"
                    label={'绑定已有的 ' + duplicate.existing.label}
                    onPress={press(() => bindIdentity($, duplicate.existing?.id || '', false))}
                  />
                ) : null}
                <Button key="dup-create" plain dimColor label="仍然新建" onPress={press(() => createBot($, duplicate.name, true))} />
              </Box>
            </Box>
          ) : null}
        </Box>
      ) : (
        <Text size="footnote" dimColor>先完成第 1 步授权，才能新建 Bot。</Text>
      )
      const importPart = (
        <Box flexDirection="column" gap="xs">
          {v.identities.length > 0 ? sectionTitle(ui, '已接入的身份') : null}
          {v.identities.map((identity) => (
            <Box key={'row-' + identity.id} flexDirection="column">
              <Button
                key={'bind-' + identity.id}
                label={identity.label + (identity.isInUseElsewhere ? '（其他会话在用）' : '')}
                onPress={press(() => bindIdentity($, identity.id, false))}
              />
              {identity.authNotice ? (
                <Box flexDirection="row" gap="xs" alignItems="center">
                  <Text size="footnote" color="warning">{identity.authNotice}</Text>
                  {identity.canReauth ? (
                    <Button key={'reauth-' + identity.id} plain label="重新授权" onPress={press(() => reauthIdentity($, identity.id))} />
                  ) : null}
                </Box>
              ) : null}
            </Box>
          ))}
          {v.conflictId ? (
            <Button key="takeover" label="仍然接管这个身份" onPress={press(() => bindIdentity($, v.conflictId || '', true))} />
          ) : null}
          {sectionTitle(ui, '用 Bot Token 导入')}
          <Button key="import-paste" label="从剪贴板读取 Bot Token" onPress={press(() => pasteToken($))} />
          <Input
            key={'import-token-' + v.formKey}
            placeholder="读不到剪贴板时，把 xoxb- 开头的令牌粘贴到这里"
            submitLabel="导入"
            onSubmit={(text) => {
              if (text.trim()) void act($, () => withFreshForm($, () => submitToken($, text)))
            }}
          />
          {sectionTitle(ui, '真人账号')}
          <Text size="footnote" dimColor>真人账号还能读写私信和群聊。</Text>
          <Button key="login" label="用 Slack 账号登录" onPress={press(() => startLogin($))} />
        </Box>
      )
      const step2 = (
        <Box flexDirection="column" {...look.card}>
          {stepTitle(ui, 2, '新建或导入身份')}
          {isAuthorizing ? null : (
            <Box flexDirection="row" gap="sm" flexWrap="wrap">
              <Button
                key="mode-create"
                variant={mode === 'create' ? 'primary' : 'secondary'}
                label="新建 Bot"
                onPress={press(() => setAddMode($, 'create'))}
              />
              <Button
                key="mode-import"
                variant={mode === 'import' ? 'primary' : 'secondary'}
                label="导入已有"
                onPress={press(() => setAddMode($, 'import'))}
              />
            </Box>
          )}
          {isAuthorizing ? waiting : mode === 'create' ? createPart : importPart}
        </Box>
      )
      const step3 = (
        <Box flexDirection="column" {...look.card}>
          {stepTitle(ui, 3, '选择频道')}
          <Text size="footnote" dimColor>绑定身份后，在这里选择要进入或加入的频道。</Text>
        </Box>
      )
      return (
        <Box flexDirection="column" gap={look.gap}>
          {header}
          {status}
          <Text dimColor>这个对话还没有绑定 Slack 身份。</Text>
          {step1}
          {step2}
          {step3}
        </Box>
      )
    }

    const bound = v.bound
    const reauthRow = bound.authNotice ? (
      <Box flexDirection="column" {...look.card}>
        <Text color="warning">{bound.authNotice}</Text>
        {bound.canReauth && !isAuthorizing ? (
          <Button key="reauth-bound" variant="primary" label="重新授权" onPress={press(() => reauthIdentity($, bound.id))} />
        ) : null}
      </Box>
    ) : null
    // Reading the count redraws the pane as each thumbnail arrives.
    await read($, previews)
    const att = attachmentsOf(
      v,
      v.threadTs ? v.threadMessages : v.messages,
      bound.canReauth
        ? {
            note: '预览附件需要重新授权一次',
            label: '重新授权',
            run: isAuthorizing ? null : press(() => reauthIdentity($, bound.id)),
          }
        : { note: '这个 Bot 还没有读取附件的权限', label: '补上权限', run: press(() => prepareScopes($)) },
      (url) => {
        void act($, () => openUrl($, url))
      },
    )

    // Step 3: a newly bound identity picks a channel it is in, or a Bot joins
    // a public one. One that is in no channel yet waits here too.
    if (v.screen === 'channels' || v.stage === 'wait_channel' || v.channels.length === 0) {
      const publicChannels = v.publicChannels
      const isBot = bound.kind === 'bot'
      const intro =
        v.channels.length > 0
          ? '选一个频道进入。'
          : isBot
            ? '它还没有加入任何频道。先加入一个。'
            : '还没找到它加入的频道。点右上角刷新再找一次。'
      return (
        <Box flexDirection="column" gap={look.gap}>
          {header}
          {status}
          {waiting}
          {reauthRow}
          {scopeCard(bound.scopeGap, false)}
          <Box flexDirection="column" {...look.card}>
            {stepTitle(ui, 3, '选择频道')}
            <Text>{'已绑定 ' + bound.label + '。' + intro}</Text>
            {v.channels.length > 0 ? sectionTitle(ui, '已加入的频道') : null}
            {v.channels.map((c) => (
              <Button
                key={'open-' + c.id}
                label={c.label + (c.unread ? '（' + c.unread + ' 条未读）' : '')}
                onPress={press(() => pickChannel($, c.id))}
              />
            ))}
            {isBot ? sectionTitle(ui, '加入公开频道') : null}
            {!isBot ? null : publicChannels === null ? (
              <Button key="list-public" label="查看可加入的公开频道" onPress={press(() => loadPublicChannels($))} />
            ) : publicChannels.length === 0 ? (
              <Text size="footnote" dimColor>没有可加入的公开频道。</Text>
            ) : null}
            {(isBot ? publicChannels ?? [] : []).map((c) => (
              <Button key={'join-' + c.id} label={'加入 ' + c.label} onPress={press(() => joinChannel($, c.id))} />
            ))}
            {v.joinHint ? <Text color="warning">{v.joinHint}</Text> : null}
            {isBot ? (
              <Text size="caption" dimColor>{'私有频道要先在 Slack 里发送 /invite @' + bound.name + ' 邀请它，再点刷新。'}</Text>
            ) : null}
          </Box>
          <Box flexDirection="row">
            <Button key="switch-identity" plain dimColor label="换个身份" onPress={press(() => unbindIdentity($))} />
          </Box>
        </Box>
      )
    }

    const channel = v.channels.find((c) => c.id === v.channelId)
    // The reply field, framed as Claude's own prompt box: a rounded card as
    // wide as the pane, the field and a small send arrow on top, and a quiet
    // line under them naming where the message goes. The desktop draws a
    // one-row field at a fixed width and a field of two rows or more as wide
    // as its room, so the card's field takes two. The terminal keeps the bare
    // one-row field.
    const replyField = (placeholder: string, target: string) => {
      const field = (
        <Input
          key={'reply-' + v.sent}
          rows={isRich ? 2 : 1}
          placeholder={placeholder}
          submitLabel={isRich ? '↑' : '发送'}
          onSubmit={(text) => {
            const clean = text.trim()
            if (clean) void act($, () => send($, clean))
          }}
        />
      )
      if (!isRich) return field
      return (
        <Box
          flexDirection="column"
          width="100%"
          borderStyle="round"
          borderColor={COMPOSER_BORDER}
          paddingX="sm"
          paddingY="xs"
          gap="xs"
        >
          {field}
          <Box flexDirection="row" justifyContent="space-between" gap="md">
            <Text size="caption" dimColor wrap="truncate-end">{target}</Text>
            <Text size="caption" dimColor>Enter 发送</Text>
          </Box>
        </Box>
      )
    }
    // A thread opens as a framed layer in the channel's place: its parent, a
    // count, the replies (the part that scrolls) and its own reply field.
    if (v.threadTs) {
      const parent = v.threadMessages.find((m) => m.ts === v.threadTs) ?? v.messages.find((m) => m.ts === v.threadTs)
      const replies = v.threadMessages.filter((m) => m.ts !== v.threadTs)
      return (
        <Box flexDirection="column" gap={look.gap} {...look.page}>
          {header}
          {status}
          {waiting}
          {reauthRow}
          {v.isScopeOpen ? scopeCard(bound.scopeGap, true) : null}
          <Box flexDirection="column" {...look.sheet}>
            <Box flexDirection="row" alignItems="center" gap="xs">
              <Text weight="semibold">Thread</Text>
              <Box flexGrow={1} flexShrink={1} minWidth={0}>
                <Text size="caption" dimColor wrap="truncate-end">{channel?.label || ''}</Text>
              </Box>
              {iconButton(ui, isRich, 'back', 'close', '关闭 Thread', '关闭', press(() => closeThread($)))}
            </Box>
            {parent ? messageRow(ui, isRich, parent, undefined, null, att) : null}
            <Text size="caption" dimColor>{replies.length > 0 ? replies.length + ' 条回复' : '还没有回复'}</Text>
            <Box flexDirection="column" overflowY="scroll">
              {replies.map((m, index) => messageRow(ui, isRich, m, replies[index - 1], null, att))}
            </Box>
            {replyField('回复这个 Thread', 'Thread · ' + (channel?.label || ''))}
          </Box>
        </Box>
      )
    }

    const list = v.messages
    const onThread = (ts: string) => {
      void act($, () => openThread($, ts))
    }
    return (
      <Box flexDirection="column" gap={look.gap} {...look.page}>
        {header}
        {status}
        {waiting}
        {reauthRow}
        {v.isScopeOpen ? scopeCard(bound.scopeGap, true) : null}
        {list.length === 0 ? (
          <Box flexDirection="column" {...look.fill}>
            <Text dimColor>{v.channelId ? '还没有消息。' : '请先选择一个频道。'}</Text>
          </Box>
        ) : (
          // The terminal keeps the reply field in place and scrolls this alone.
          <Box flexDirection="column" overflowY="scroll" {...look.fill}>
            {list.map((m, index) => messageRow(ui, isRich, m, list[index - 1], onThread, att))}
          </Box>
        )}
        {v.channelId ? replyField('发消息到 ' + (channel?.label || '频道'), channel?.label || '') : null}
      </Box>
    )
  })
}
