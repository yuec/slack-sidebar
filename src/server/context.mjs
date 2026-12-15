// What every part of the server shares: the host profile, constants, the
// OAuth session manager, the MCP server instance and the registerTool wrapper.
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  getActivePollMode,
  getHostProfile,
  resolveAllHostBinaries,
  resolveHostBinaryForId,
  threadAdapterOf,
} from '../hosts/index.mjs';
import { getIdentityById, loadConfig, upsertIdentityConfig } from '../shared/config.mjs';
import { getJoinedChannel } from '../shared/conversations.mjs';
import { getDb } from '../shared/db.mjs';
import { createSlackBotAppFromManifest } from '../shared/oauth.mjs';
import { getActiveHostId, getDataDir } from '../shared/paths.mjs';
import {
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityWorkspaceUsers,
  verifyIdentityToken,
} from '../shared/slack-api.mjs';
import { checkPanelPayload, isPanelResult } from '../protocol/panel.mjs';
import { resolveModelIdentity } from './state.mjs';
import { belongsToThread, createScopedOAuth, currentThread, withToolContext } from './thread-context.mjs';

export const __filename = fileURLToPath(import.meta.url);

export const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

export const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');

export const APP_URI = 'ui://slack-sidebar/app.html';

export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const LEASE_TTL_MS = 15000;

export const ACTIVE_HOST = getActiveHostId();

// What differs between hosts comes from here. An unknown host stops the server.
export const HOST = getHostProfile(ACTIVE_HOST);

export const ACTIVE_POLL_MODE = getActivePollMode({ hostId: ACTIVE_HOST });

// What the panel needs to know about its host.
export const HOST_UI = { opensSystemBrowser: HOST.opensSystemBrowser, threadAdapter: threadAdapterOf(HOST) };

export const lastWorkspaceUserSyncByIdentity = new Map();

// A marketplace upgrade can remove this version's files before the desktop
// reconnects its stdio transport. Serve a consistent snapshot for its lifetime.
export const pluginVersion = readPluginVersion();

export const appHtml = readBuiltAppHtml();

export function getScopedHostAdapters(cfg = null) {
  if (HOST.servesAllHosts) {
    return resolveAllHostBinaries();
  }
  const list = [];
  const seen = new Set();
  const primary = resolveHostBinaryForId(ACTIVE_HOST);
  if (primary) {
    list.push(primary);
    seen.add(primary.id);
  }
  for (const ident of cfg?.identities || []) {
    const aid = String(ident?.target?.adapter || '').trim().toLowerCase();
    if (aid && !seen.has(aid)) {
      const extra = resolveHostBinaryForId(aid);
      if (extra) {
        list.push(extra);
        seen.add(extra.id);
      }
    }
  }
  return list;
}

export function readPluginVersion() {
  const manifest = fs.existsSync(path.join(PLUGIN_ROOT, HOST.manifestPath)) ? HOST.manifestPath : 'plugin.json';
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, manifest), 'utf8')).version;
}

// OAuth callbacks may run outside the original request's async context.
export function threadTarget(sessionId = currentThread()) {
  return sessionId ? { adapter: threadAdapterOf(HOST), sessionId, autoCreateSession: false } : null;
}

export function saveBoundIdentity(input, threadId, force = false) {
  if (!threadId) return upsertIdentityConfig(input);
  return upsertIdentityConfig(
    { ...input, target: threadTarget(threadId) },
    { exclusiveConversationBinding: true, requireAvailableFor: force ? null : threadTarget(threadId) }
  );
}

// The Slack app already exists before the user grants OAuth. Keep only its
// client credentials in the private profile so a remount can resume setup.
export function pendingBotPath(threadId, name) {
  const key = createHash('sha256').update(JSON.stringify([threadId, name.toLowerCase()])).digest('hex');
  return path.join(getDataDir(), `pending-bot-${key}.json`);
}

export async function prepareBot(db, name, displayName, allowDuplicate) {
  const thread = currentThread();
  if (!thread) return createSlackBotAppFromManifest(db, { name, displayName });
  const file = pendingBotPath(thread, displayName);
  const key = path.basename(file);
  const owner = randomUUID();
  if (!db.tryAcquireLock(key, owner, 60_000)) throw new Error('此 Bot 正在创建中，请稍后重试。');
  try {
    if (!allowDuplicate && fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    const { appId, clientId, clientSecret } = await createSlackBotAppFromManifest(db, {
      name, displayName, description: 'Slack Sidebar',
    });
    const credentials = { appId, clientId, clientSecret };
    fs.writeFileSync(file, JSON.stringify(credentials), { mode: 0o600 });
    return credentials;
  } finally {
    db.releaseLock(key, owner);
  }
}

export const oauthManager = createScopedOAuth(async ({
  kind,
  accessToken,
  refreshToken,
  tokenExpiresAt,
  userId,
  botUserId,
  appId,
  clientId,
  clientSecret,
  teamId,
  teamName,
  requestedName,
  paneId,
  existingIdentityId,
}, threadId, stillCurrent) => {
  const db = getDb();
  const verified = await verifyIdentityToken(accessToken).catch(() => ({
    userId: botUserId || userId || '',
    botId: '',
    userName: '',
    teamId: teamId || '',
    teamName: teamName || '',
  }));

  const resolvedUserId = verified.userId || botUserId || userId || '';
  const resolvedTeamId = verified.teamId || teamId || '';
  const resolvedTeamName = verified.teamName || teamName || '';
  const resolvedHandle = verified.userName || '';
  const resolvedName =
    requestedName ||
    resolvedHandle ||
    (kind === 'user' ? 'Slack User' : 'Slack Bot');

  if (!stillCurrent()) throw new Error('本次授权已取消。');
  const { config: nextCfg, identity } = saveBoundIdentity({
    id: existingIdentityId || undefined,
    kind,
    name: resolvedName,
    handle: resolvedHandle,
    teamId: resolvedTeamId,
    teamName: resolvedTeamName,
    userId: resolvedUserId,
    botId: verified.botId || '',
    appId: appId || '',
    clientId: clientId || '',
    clientSecret: clientSecret || '',
    accessToken,
    refreshToken: refreshToken || '',
    tokenExpiresAt: tokenExpiresAt || 0,
    enabled: true,
  }, threadId);
  if (threadId && kind === 'bot' && !existingIdentityId && requestedName) {
    const file = pendingBotPath(threadId, requestedName);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  if (paneId) db.claimIdentityLease(identity.id, paneId, { force: true, ttlMs: LEASE_TTL_MS });

  db.setKv(`identity_auth_notice:${identity.id}`, null);
  await syncIdentityWorkspaceUsers(db, identity).catch(() => {});
  db.reconcileAllCachedUserNames();
  if (resolvedUserId) {
    const userRec = db.getUser(resolvedUserId);
    if (userRec && !requestedName && kind === 'user') {
      upsertIdentityConfig({
        id: identity.id,
        name: userRec.display_name || userRec.name || identity.name,
        handle: userRec.name || identity.handle,
      });
    }
  }
  db.reconcileAllCachedUserNames();

  const latestCfg = loadConfig();
  const activeIdentity = getIdentityById(latestCfg, identity.id) || identity;
  const syncRes = await syncIdentityChannels(db, activeIdentity).catch(() => ({ channels: [] }));
  const channels = syncRes.channels || [];
  let firstChannelId = null;
  if (channels.length > 0) {
    const lastView = db.getLastIdentityView(activeIdentity.id);
    const stillExists = channels.some((c) => c.id === lastView?.channelId);
    firstChannelId = stillExists ? lastView.channelId : channels[0].id;
    db.setLastIdentityView(activeIdentity.id, firstChannelId, null);
    await syncIdentityChannelHistory(db, latestCfg, activeIdentity, firstChannelId, {
      limit: 40,
      syncUpdatedThreads: false,
      retries: 0,
      timeoutMs: 8000,
    }).catch(() => {});
  }

  if (paneId) {
    db.touchIdentityLease(activeIdentity.id, paneId, {
      activeChannelId: firstChannelId,
      activeThreadTs: null,
      ttlMs: LEASE_TTL_MS,
    });
  }

  db.bumpSyncSeq();
  return {
    identityId: activeIdentity.id,
    kind: activeIdentity.kind,
    name: activeIdentity.name,
    userId: activeIdentity.userId,
    botId: activeIdentity.botId,
    teamName: activeIdentity.teamName,
    teamId: nextCfg.identities.find((i) => i.id === activeIdentity.id)?.teamId || '',
  };
});

export const CAPABILITIES_CATALOG = {
  tools: [
    { name: 'open_slack_sidebar', title: '打开/聚焦侧边栏', description: '在当前客户端打开 Slack 面板，优先恢复当前对话的身份和频道。' },
    { name: 'slack_list_identities', title: '列出已接入身份', description: '查看本地 Bot 与真人 Slack 账号池、绑定的对话及租约状态（不含密钥）。' },
    { name: 'slack_bind_conversation', title: '登记会话绑定', description: '为指定 Slack 身份登记宿主会话 ID，用于后台唤醒。' },
    { name: 'slack_list_channels', title: '列出已加入的频道', description: 'Bot 只列出已加入的公开和私有频道。真人账号还可查看一对一及多人私信。' },
    { name: 'slack_get_active_context', title: '读取当前激活会话', description: '读取指定身份当前在侧边栏选中的频道或 Thread 消息。' },
    { name: 'slack_read_messages', title: '读取频道消息', description: '读取指定身份已加入频道的消息历史（支持实时刷新）。' },
    { name: 'slack_read_thread', title: '读取 Thread 回复', description: '读取指定消息的完整 Thread 讨论串。' },
    { name: 'slack_search_messages', title: '搜索 Slack 消息', description: '在指定身份已加入频道的本地 SQLite 缓存内检索，或（真人身份）调用全工作区搜索 API。' },
    { name: 'slack_send_message', title: '以指定身份发消息', description: '以指定 Bot 或真人身份向频道或 Thread 发送消息（自动解析 @提及 与引用块）。' },
    { name: 'slack_delete_message', title: '撤回/删除消息', description: '撤回指定身份本人发出的 Slack 消息并同步本地缓存。' },
    { name: 'slack_set_channel_mute', title: '频道静音开关', description: '静音或取消静音指定身份在某个已入群频道的消息唤醒。' },
    { name: 'slack_set_watch_channel', title: '星标关注频道', description: '为指定身份的频道添加或取消星标置顶（active_only 模式下仍保持监听）。' },
    { name: 'slack_sidecar_status', title: 'Sidecar 与投递状态', description: '查看后台引擎心跳、agentapi 可用性、身份队列与唤醒日志。' },
    { name: 'slack_get_config', title: '查看配置与能力', description: '读取全部非敏感配置项、Schema 说明、身份摘要及能力清单。' },
    { name: 'slack_update_config', title: '修改非敏感配置', description: '动态修改轮询间隔、监听范围、别名、唤醒规则与熔断阈值（禁止修改凭证）。' },
  ],
  resources: [
    { uri: 'slack://active', mimeType: 'text/plain', description: '当前活动身份激活会话的纯文本记录。' },
    { uri: 'slack://identity/{identityId}/active', mimeType: 'text/plain', description: '按身份 ID 获取其激活频道/Thread 记录。' },
    { uri: 'slack://channel/{channelId}', mimeType: 'text/plain', description: '按频道 ID 获取会话纯文本记录。' },
    { uri: 'slack://config', mimeType: 'application/json', description: '非敏感配置、Schema 说明、身份摘要与能力总览 JSON。' },
  ],
  sidecarFeatures: [
    '对等单活身份模型：每个会话侧边栏绑定 1 个独立 Bot（或真人账号），共用同一底层频道同步与路由管道',
    'App Factory 自动化创建 Bot（tooling.tokens.rotate + apps.manifest.create）+ 手动 Manifest 粘贴 + PKCE 真人一键登录',
    '按身份自动发现已入群频道（users.conversations），首次入群自动设基线水位线，不重放历史消息',
    '同频道多 Bot 合并轮询去重 + 连续自动化消息防互 @ 熔断（maxAutomatedHops）',
    '侧栏在线时通过 app.sendMessage 通知，离线时按身份绑定调用宿主 CLI',
  ],
};

export function readBuiltAppHtml() {
  if (fs.existsSync(DIST_APP_HTML)) {
    return fs.readFileSync(DIST_APP_HTML, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>Slack Sidebar UI not built yet</h3><p>Run <code>npm run build</code> in <code>${PLUGIN_ROOT}</code>.</p></body></html>`;
}

export const SERVER_INSTRUCTIONS = [
  'Slack Sidebar supports Slack Bots and human accounts bound to individual conversations.',
  'Bots use joined public and private channels, including threads. Only human accounts can access direct and group messages.',
  HOST.bindingInstruction,
  '2. Messages starting with `[Slack -> @Name]` and ending with `ref: identity=<id> channel=<channelId> [thread=<threadTs>] ts=<ts>` are Slack notifications:',
  '   - When full context is needed, call `slack_read_messages(identityId, channelId, refresh=true)` and, if `thread=` is present, `slack_read_thread(identityId, channelId, threadTs, refresh=true)`.',
  '   - The plugin never sends automatic replies to Slack. Decide whether, when, and what to reply based on context and user instructions, and confirm before posting to shared channels when unsure.',
  '   - When replying, pass `identityId` from `ref:`, `channelId`, and `threadTs` set to `thread=` if present (otherwise `ts=`) to `slack_send_message`.',
].join('\n');

export const server = new McpServer(
  {
    name: 'slack-sidebar',
    version: pluginVersion,
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
    instructions: SERVER_INSTRUCTIONS,
  }
);

// Both UI and model requests on a shared transport must use their own thread.
const CHECK_PROTOCOL = process.env.SLACK_SIDEBAR_CHECK_PROTOCOL === '1';

export function registerTool(name, definition, handler) {
  server.registerTool(name, definition, (args, extra) => {
    return withToolContext(ACTIVE_HOST, args, extra, async () => {
      const thread = currentThread();
      const identityId = args?.identityId || args?.existingIdentityId;
      if (thread && name.startsWith('app_') && identityId &&
          !['app_get_bootstrap', 'app_bind_pane_identity', 'app_poll_updates'].includes(name)) {
        const identity = getIdentityById(loadConfig(), identityId);
        if (!belongsToThread(identity) && (name !== 'app_remove_identity' || identity?.target.sessionId)) {
          return { isError: true, content: [{ type: 'text', text: '此身份未绑定当前对话，请先在侧栏绑定。' }] };
        }
      }
      // Explicit channel IDs also reach UI tools that read the shared cache directly.
      // Joining is the one operation that precedes membership. Polls recover a stale view below.
      if (args?.channelId && name !== 'app_join_public_channel' && name !== 'app_poll_updates') {
        const { identity, error } = resolveModelIdentity(loadConfig(), args.identityId);
        if (error) return { isError: true, content: [{ type: 'text', text: error }] };
        if (identity.kind === 'bot' && !getJoinedChannel(getDb(), identity, args.channelId)) {
          return { isError: true, content: [{ type: 'text', text: 'Bot 仅支持已加入的公开频道和私有频道。' }] };
        }
      }
      const result = await handler(args, extra);
      if (thread && result.structuredContent && isPanelResult(name)) {
        result.structuredContent.currentThreadId = thread;
        // The server has already persisted the binding. No synthetic chat message is needed.
        if (name !== 'app_get_handshake_prompt') delete result.structuredContent.handshakePrompt;
      }
      // The test suites check every panel result against the panel protocol.
      if (CHECK_PROTOCOL && result.structuredContent && isPanelResult(name)) {
        checkPanelPayload(name, result.structuredContent);
      }
      return result;
    });
  });
}
