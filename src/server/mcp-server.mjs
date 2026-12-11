import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  CONFIG_SCHEMA_DOCS,
  getConfigWithSchema,
  getIdentityById,
  getSafeAppFactorySummary,
  getSafeConfigSummary,
  getSafeIdentitySummary,
  loadConfig,
  removeIdentityConfig,
  saveAppFactoryConfig,
  saveConfig,
  upsertIdentityConfig,
} from '../shared/config.mjs';
import { closeDb, getDb } from '../shared/db.mjs';
import {
  buildCreateBotAppUrl,
  createOAuthSessionManager,
  createSlackBotAppFromManifest,
  formatBotManifestYaml,
  rotateSlackConfigToken,
  validateNewBotEnglishName,
} from '../shared/oauth.mjs';
import { getAgentApiResolution } from '../shared/paths.mjs';
import {
  buildKnownMentionUsers,
  deleteMessageAsIdentity,
  formatQuotedText,
  joinPublicChannelAsIdentity,
  listPublicChannelsForIdentity,
  postMessageAsIdentity,
  searchMessagesAsIdentity,
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityThreadReplies,
  syncIdentityWorkspaceUsers,
  verifyIdentityToken,
} from '../shared/slack-api.mjs';
import { buildIdentityHandshakePrompt } from '../shared/wakeup-matcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
const APP_URI = 'ui://slack-sidebar/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const LEASE_TTL_MS = 15000;
const lastWorkspaceUserSyncByIdentity = new Map();

function getPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '3.0.0');
  } catch {
    return '3.0.0';
  }
}

const oauthManager = createOAuthSessionManager({
  onAuthorized: async ({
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
  }) => {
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

    const { config: nextCfg, identity } = upsertIdentityConfig({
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
    });

    db.setKv(`identity_auth_notice:${identity.id}`, null);
    if (identity.id === 'user-default') {
      db.setKv('auth_notice', null);
    }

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
    const selectableChannels =
      kind === 'bot' ? channels.filter((c) => c.kind !== 'im') : channels;
    let firstChannelId = null;
    if (selectableChannels.length > 0) {
      const lastView = db.getLastIdentityView(activeIdentity.id);
      const stillExists = selectableChannels.some((c) => c.id === lastView?.channelId);
      firstChannelId = stillExists ? lastView.channelId : selectableChannels[0].id;
      db.setLastIdentityView(activeIdentity.id, firstChannelId, null);
      await syncIdentityChannelHistory(db, latestCfg, activeIdentity, firstChannelId, {
        limit: 40,
        syncUpdatedThreads: false,
        retries: 0,
        timeoutMs: 8000,
      }).catch(() => {});
    }

    if (paneId) {
      db.claimIdentityLease(activeIdentity.id, paneId, {
        force: true,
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
  },
});

const CAPABILITIES_CATALOG = {
  tools: [
    { name: 'open_slack_sidebar', title: '打开/聚焦侧边栏', description: '在 Antigravity 右侧边栏或全屏页打开 Slack 面板，支持指定 identityId 或 conversationId。' },
    { name: 'slack_list_identities', title: '列出已接入身份', description: '查看本地 Bot 与真人 Slack 账号池、绑定的对话及租约状态（不含密钥）。' },
    { name: 'slack_bind_conversation', title: '登记会话绑定', description: '为指定 Slack 身份登记 Antigravity Conversation ID，使侧边栏切走后可走后台唤醒。' },
    { name: 'slack_list_channels', title: '列出已入群频道', description: '仅列出指定身份已加入的公开/私密频道、群聊与私信（支持静音状态查看）。' },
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
    '双通道投递：侧边栏在线走 app.sendMessage，切走标签页离线自动回退 agentapi send-message',
  ],
};

function formatSlackTs(ts) {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return String(ts || '');
  return new Date(sec * 1000).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatMessagesMarkdown(channel, messages, threadTs = null) {
  const title = channel ? `${channel.name} (${channel.id})` : 'Unknown Channel';
  const header = threadTs
    ? `Slack Thread in ${title} [thread_ts: ${threadTs}]`
    : `Slack Channel: ${title}`;
  if (!messages || messages.length === 0) {
    return `${header}\n\n(No messages cached yet.)`;
  }
  const lines = messages.map((m) => {
    const time = formatSlackTs(m.ts);
    const replyTag = m.reply_count > 0 ? ` [${m.reply_count} replies, thread_ts=${m.ts}]` : '';
    return `- [${time}] ${m.user_name}: ${m.text}${replyTag} (ts=${m.ts})`;
  });
  return `${header}\n\n${lines.join('\n')}`;
}

function getSidecarHealth(db) {
  const hb = db.getKv('sidecar_heartbeat', null);
  if (!hb) {
    return {
      running: false,
      status: 'not_started',
      mode: 'unknown',
      userPollerActive: false,
      identityCount: 0,
      activeIdentityCount: 0,
      activeChannelCount: 0,
      agentApi: getAgentApiResolution(),
      lastEventAt: 0,
      lastError: '',
      updatedAt: 0,
    };
  }
  const stale = Date.now() - Number(hb.updatedAt || 0) > 20000;
  return {
    ...hb,
    agentApi: hb.agentApi || getAgentApiResolution(),
    running: !stale && hb.status !== 'stopped',
    stale,
  };
}

function buildRuntimeIdentities(db, cfg) {
  const leases = new Map(
    db.listIdentityLeases({ ttlMs: LEASE_TTL_MS }).map((l) => [l.identity_id, l])
  );
  return (cfg.identities || []).map((ident) => {
    const channels = db.listIdentityChannels(ident.id);
    const lease = leases.get(ident.id) || null;
    const authNotice = db.getKv(`identity_auth_notice:${ident.id}`, null);
    const pendingInboxCount = db.countPendingInbox(ident.id);
    return getSafeIdentitySummary(ident, {
      lease,
      authNotice,
      channelCount: channels.length,
      unmutedChannelCount: channels.filter((c) => !c.muted).length,
      pendingInboxCount,
    });
  });
}

function resolveModelIdentity(cfg, identityId) {
  const reqId = String(identityId || '').trim().toLowerCase();
  const list = cfg?.identities || [];
  if (reqId) {
    const found = getIdentityById(cfg, reqId);
    if (!found) {
      return {
        error: `Identity "${identityId}" not found. Call slack_list_identities to see valid IDs.`,
      };
    }
    return { identity: found };
  }
  if (list.length === 1) {
    return { identity: list[0] };
  }
  if (list.length === 0) {
    return {
      error: 'No Slack identity configured yet. Open the Slack Sidebar to bind or authorize a Bot or Slack account.',
    };
  }
  const available = list.map((i) => `${i.id} (${i.kind}: @${i.name})`).join(', ');
  return {
    error: `Multiple Slack identities are configured; specify identityId explicitly. Available: ${available}`,
  };
}

function resolveIdentityChannel(db, identityId, { channelId, channelName } = {}) {
  if (channelId) {
    return db.getIdentityChannel(identityId, channelId);
  }
  if (channelName) {
    return db.findIdentityChannelByName(identityId, channelName);
  }
  const lease = db.getIdentityLease(identityId, { ttlMs: LEASE_TTL_MS });
  const lastView = db.getLastIdentityView(identityId);
  const candidateId =
    (lease?.active && lease.active_channel_id) || lastView?.channelId || null;
  if (candidateId) {
    const ch = db.getIdentityChannel(identityId, candidateId);
    if (ch) return ch;
  }
  const all = db.listIdentityChannels(identityId);
  return all[0] || null;
}

function listDeliverablePaneWakeups(db, identity) {
  if (!identity || !identity.enabled || !identity.wakeup?.enabled) return [];
  const items = db.listPendingInboxItems(identity.id, {
    statuses: ['pending', 'pending_pane'],
    limit: 10,
  });
  if (items.length === 0) return [];

  const cooldownMs = Math.max(0, Number(identity.wakeup?.cooldownSec || 0)) * 1000;
  const now = Date.now();
  const out = [];
  for (const item of items) {
    if (cooldownMs > 0) {
      const lastAt = db.getLastIdentityWakeupAt(identity.id, item.channel_id);
      if (lastAt && now - lastAt < cooldownMs) {
        continue;
      }
    }
    out.push({
      id: item.id,
      identityId: item.identity_id,
      channelId: item.channel_id,
      ts: item.ts,
      threadTs: item.thread_ts || null,
      senderName: item.sender_name || '',
      matchedRule: item.matched_rule,
      prompt: item.prompt,
    });
  }
  return out;
}

function toSelfIdentity(ident) {
  if (!ident) return null;
  return {
    userId: ident.userId || '',
    botId: ident.botId || '',
    name: ident.handle || ident.name || ident.id,
    displayName: ident.name || ident.handle || ident.id,
    handle: ident.handle || ident.name || ident.id,
    realName: '',
  };
}

async function buildUiState(db, cfg, { paneId = null, identityId = null, limit = 60 } = {}) {
  const pluginVersion = getPluginVersion();
  const sidecar = getSidecarHealth(db);
  const agentApi = getAgentApiResolution();
  const appFactory = getSafeAppFactorySummary(
    cfg.appFactory,
    db.getKv('factory_auth_notice', null)
  );
  const identities = buildRuntimeIdentities(db, cfg);
  const users = buildKnownMentionUsers(db, cfg);
  const safeConfig = getSafeConfigSummary(cfg);
  const oauthStatus = oauthManager.getStatus();

  const reqId = String(identityId || '').trim().toLowerCase();
  const rawBound = reqId ? getIdentityById(cfg, reqId) : null;

  if (!rawBound) {
    return {
      stage: 'unbound',
      pluginVersion,
      boundIdentity: null,
      identities,
      channels: [],
      users,
      activeView: { channelId: null, threadTs: null },
      activeChannel: null,
      messages: [],
      threadMessages: [],
      latestChannelTs: '0',
      selfIdentity: null,
      inboxItems: [],
      pendingWakeups: [],
      blockedThreads: [],
      authNotice: null,
      appFactory,
      sidecar,
      agentApi,
      oauthStatus,
      config: safeConfig,
      configSchema: CONFIG_SCHEMA_DOCS,
      capabilities: CAPABILITIES_CATALOG,
      seq: db.getSyncSeq(),
    };
  }

  const channels = db.listIdentityChannels(rawBound.id);
  const groupChannels = channels.filter((c) => c.kind !== 'im');
  const stage =
    rawBound.kind === 'bot'
      ? groupChannels.length === 0
        ? 'wait_channel'
        : 'active'
      : channels.length === 0
        ? 'wait_channel'
        : 'active';

  const lease = db.getIdentityLease(rawBound.id, { ttlMs: LEASE_TTL_MS });
  const lastView = db.getLastIdentityView(rawBound.id);
  const preferredDefault =
    rawBound.kind === 'bot' ? groupChannels[0] || null : channels[0] || null;
  let activeChannelId =
    (lease?.active && lease.active_channel_id) || lastView?.channelId || null;
  let activeThreadTs =
    lease?.active && lease.active_channel_id
      ? lease.active_thread_ts || null
      : lastView?.threadTs || null;

  if (!activeChannelId || !channels.some((c) => c.id === activeChannelId)) {
    activeChannelId = preferredDefault?.id || null;
    activeThreadTs = null;
  } else if (
    stage === 'active' &&
    rawBound.kind === 'bot' &&
    groupChannels.length > 0 &&
    !lease?.active_channel_id &&
    lastView?.channelId === activeChannelId &&
    channels.find((c) => c.id === activeChannelId)?.kind === 'im'
  ) {
    activeChannelId = groupChannels[0].id;
    activeThreadTs = null;
  }

  const activeView = { channelId: activeChannelId, threadTs: activeThreadTs };
  if (stage === 'active' && activeChannelId && activeChannelId !== lastView?.channelId) {
    db.setLastIdentityView(rawBound.id, activeChannelId, activeThreadTs);
  }
  if (paneId && lease?.pane_id === paneId) {
    db.touchIdentityLease(rawBound.id, paneId, {
      activeChannelId: stage === 'active' ? activeChannelId : lease?.active_channel_id || null,
      activeThreadTs:
        stage === 'active'
          ? activeThreadTs
          : lease?.active_channel_id
            ? lease.active_thread_ts || null
            : null,
      ttlMs: LEASE_TTL_MS,
    });
  }

  const activeChannel = activeChannelId ? db.getIdentityChannel(rawBound.id, activeChannelId) : null;
  const messages = activeChannel ? db.listMessages(activeChannel.id, { limit }) : [];
  const threadMessages =
    activeChannel && activeThreadTs
      ? db.listThreadMessages(activeChannel.id, activeThreadTs)
      : [];

  const authNotice = db.getKv(`identity_auth_notice:${rawBound.id}`, null);
  const inboxItems = db.listIdentityInbox(rawBound.id, { limit: 20 });
  const pendingWakeups = listDeliverablePaneWakeups(db, rawBound);
  const blockedThreads = db.listIdentityInbox(rawBound.id, {
    statuses: ['blocked_hop_limit'],
    limit: 10,
  });

  const boundIdentity =
    identities.find((i) => i.id === rawBound.id) ||
    getSafeIdentitySummary(rawBound, {
      lease,
      authNotice,
      channelCount: channels.length,
      unmutedChannelCount: channels.filter((c) => !c.muted).length,
      pendingInboxCount: db.countPendingInbox(rawBound.id),
    });

  return {
    stage,
    pluginVersion,
    boundIdentity,
    identities,
    channels,
    users,
    activeView,
    activeChannel,
    messages,
    threadMessages,
    latestChannelTs: activeChannel ? db.getLatestAnyChannelTs(activeChannel.id) : '0',
    selfIdentity: toSelfIdentity(rawBound),
    inboxItems,
    pendingWakeups,
    blockedThreads,
    authNotice,
    appFactory,
    sidecar,
    agentApi,
    oauthStatus,
    config: safeConfig,
    configSchema: CONFIG_SCHEMA_DOCS,
    capabilities: CAPABILITIES_CATALOG,
    seq: db.getSyncSeq(),
  };
}

function readBuiltAppHtml() {
  if (fs.existsSync(DIST_APP_HTML)) {
    return fs.readFileSync(DIST_APP_HTML, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>Slack Sidebar UI not built yet</h3><p>Run <code>npm run build</code> in <code>${PLUGIN_ROOT}</code>.</p></body></html>`;
}

const SERVER_INSTRUCTIONS = [
  'Slack Sidebar v3 supports peer-to-peer multi-identity sessions (Bots and human Slack accounts):',
  '1. When you receive `[Slack Identity Bound]`, remember the `identityId` for future Slack tool calls, read `ANTIGRAVITY_CONVERSATION_ID` if available in the environment, and call `slack_bind_conversation(identityId, conversationId)` once without posting to Slack.',
  '2. Messages starting with `[Slack -> @Name]` or `[Slack]` and ending with `ref: [identity=<id>] channel=<channelId> [thread=<threadTs>] ts=<ts>` are Slack notifications:',
  '   - When full context is needed, call `slack_read_messages(identityId, channelId, refresh=true)` and, if `thread=` is present, `slack_read_thread(identityId, channelId, threadTs, refresh=true)`.',
  '   - The plugin never sends automatic replies to Slack. Decide whether, when, and what to reply based on context and user instructions, and confirm before posting to shared channels when unsure.',
  '   - When replying, pass `identityId` from `ref:`, `channelId`, and `threadTs` set to `thread=` if present (otherwise `ts=`) to `slack_send_message`.',
].join('\n');

const server = new McpServer(
  {
    name: 'slack-sidebar',
    version: getPluginVersion(),
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
    instructions: SERVER_INSTRUCTIONS,
  }
);

// 1. MCP App UI Resource
server.registerResource(
  'slack-sidebar-app',
  APP_URI,
  {
    title: 'Slack Sidebar App',
    description: 'Interactive Slack channels, DMs, threads, and Bot onboarding sidebar for Antigravity.',
    mimeType: APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: readBuiltAppHtml(),
      },
    ],
  })
);

// 2. Slack Transcript & Config Resources
server.registerResource(
  'slack-active-transcript',
  'slack://active',
  {
    title: 'Active Slack Conversation',
    description: 'Plain-text transcript of the active Slack channel or thread.',
    mimeType: 'text/plain',
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, null);
    if (resolved.error) {
      return {
        contents: [{ uri: 'slack://active', mimeType: 'text/plain', text: resolved.error }],
      };
    }
    const ident = resolved.identity;
    const channel = resolveIdentityChannel(db, ident.id);
    const lastView = db.getLastIdentityView(ident.id);
    const threadTs =
      channel && lastView?.channelId === channel.id ? lastView?.threadTs || null : null;
    const messages = channel
      ? threadTs
        ? db.listThreadMessages(channel.id, threadTs)
        : db.listMessages(channel.id, { limit: 40 })
      : [];
    return {
      contents: [
        {
          uri: 'slack://active',
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages, threadTs),
        },
      ],
    };
  }
);

server.registerResource(
  'slack-identity-active-transcript',
  new ResourceTemplate('slack://identity/{identityId}/active', { list: undefined }),
  {
    title: 'Identity Active Slack Conversation',
    description: 'Plain-text transcript of a specific Slack identity active channel or thread.',
    mimeType: 'text/plain',
  },
  async (uri, variables) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, variables?.identityId);
    if (resolved.error) {
      return {
        contents: [{ uri: uri.href, mimeType: 'text/plain', text: resolved.error }],
      };
    }
    const ident = resolved.identity;
    const channel = resolveIdentityChannel(db, ident.id);
    const lastView = db.getLastIdentityView(ident.id);
    const threadTs =
      channel && lastView?.channelId === channel.id ? lastView?.threadTs || null : null;
    const messages = channel
      ? threadTs
        ? db.listThreadMessages(channel.id, threadTs)
        : db.listMessages(channel.id, { limit: 40 })
      : [];
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages, threadTs),
        },
      ],
    };
  }
);

server.registerResource(
  'slack-channel-transcript',
  new ResourceTemplate('slack://channel/{channelId}', { list: undefined }),
  {
    title: 'Slack Channel Transcript',
    description: 'Plain-text transcript of a specific Slack channel by ID.',
    mimeType: 'text/plain',
  },
  async (uri, variables) => {
    const db = getDb();
    const channelId = String(variables?.channelId || '');
    const channel = db.getChannel(channelId);
    const messages = channelId ? db.listMessages(channelId, { limit: 50 }) : [];
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages),
        },
      ],
    };
  }
);

server.registerResource(
  'slack-config',
  'slack://config',
  {
    title: 'Slack Sidebar Config & Capabilities',
    description:
      'Non-secret configuration values, schema metadata, identity summaries, Sidecar status, and exposed capabilities catalog.',
    mimeType: 'application/json',
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    return {
      contents: [
        {
          uri: 'slack://config',
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              config: getConfigWithSchema(cfg),
              identities: buildRuntimeIdentities(db, cfg),
              sidecar: getSidecarHealth(db),
              agentApi: getAgentApiResolution(),
              capabilities: CAPABILITIES_CATALOG,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// 3. Model-Visible Tools

server.registerTool(
  'open_slack_sidebar',
  {
    title: 'Slack',
    description:
      'Open or focus the interactive Slack Sidebar UI in the Antigravity side panel. When called without identityId/conversationId, opens the identity picker/onboarding view.',
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe('Optional Antigravity conversation ID to auto-select its bound Slack identity.'),
      identityId: z.string().optional().describe('Optional Slack identity ID to bind/focus.'),
      channelId: z.string().optional().describe('Optional Slack channel/DM ID to focus.'),
      threadTs: z.string().optional().describe('Optional thread parent timestamp to open.'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Slack' },
          { type: 'global', title: 'Slack' },
        ],
      },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();

    let targetIdentityId = args.identityId ? String(args.identityId).trim().toLowerCase() : null;
    if (!targetIdentityId && args.conversationId) {
      const matched = (cfg.identities || []).find(
        (i) => i.boundConversationId === String(args.conversationId).trim()
      );
      if (matched) targetIdentityId = matched.id;
    }

    if (targetIdentityId && args.channelId) {
      db.setLastIdentityView(targetIdentityId, args.channelId, args.threadTs || null);
      db.markIdentityChannelRead(targetIdentityId, args.channelId);
    }

    const state = await buildUiState(db, cfg, { identityId: targetIdentityId, limit: 40 });
    const summaryText = [
      `Slack Sidebar ready (stage=${state.stage}, identities=${state.identities.length}, sidecar=${state.sidecar.running}).`,
      state.boundIdentity
        ? `Bound identity: ${state.boundIdentity.id} (@${state.boundIdentity.name}). Active channel: ${state.activeChannel ? `${state.activeChannel.name} (${state.activeChannel.id})` : 'none'}.`
        : 'No identity pre-bound for this launch; use the side panel to pick or authorize a Slack Bot / account.',
      state.activeChannel
        ? `\n${formatMessagesMarkdown(state.activeChannel, state.messages.slice(-10), state.activeView?.threadTs)}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'slack_list_identities',
  {
    title: 'List Slack Identities',
    description:
      'List all configured Slack Bot and human user identities in the local pool along with their bound conversations and lease status (never exposes secrets).',
    inputSchema: {},
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    const identities = buildRuntimeIdentities(db, cfg);
    const text =
      identities.length === 0
        ? 'No Slack identities configured yet.'
        : identities
            .map(
              (i) =>
                `- ${i.id} [${i.kind}] @${i.name} (${i.teamName || i.teamId || 'no-team'}) channels=${i.channelCount} lease=${i.lease?.active ? i.lease.pane_id : 'idle'} boundConv=${i.boundConversationId || 'none'} pending=${i.pendingInboxCount}`
            )
            .join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { identities },
    };
  }
);

server.registerTool(
  'slack_bind_conversation',
  {
    title: 'Bind Slack Identity to Antigravity Conversation',
    description:
      'Register this Antigravity conversation ID (e.g. from ANTIGRAVITY_CONVERSATION_ID) on a Slack identity so offline background wakeups can route via agentapi.',
    inputSchema: {
      identityId: z.string().describe('Slack identity ID (e.g. bot-pm).'),
      conversationId: z.string().min(1).describe('Antigravity conversation ID to bind.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const target = getIdentityById(cfg, args.identityId);
    if (!target) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Identity "${args.identityId}" not found. Call slack_list_identities first.`,
          },
        ],
      };
    }

    const cleanConvId = String(args.conversationId).trim();
    const { identity } = upsertIdentityConfig(
      { id: target.id, boundConversationId: cleanConvId },
      { exclusiveConversationBinding: true }
    );
    const seq = db.bumpSyncSeq();
    const safe = getSafeIdentitySummary(identity);
    return {
      content: [
        {
          type: 'text',
          text: `Bound identity ${safe.id} (@${safe.name}) to conversation ${cleanConvId}.`,
        },
      ],
      structuredContent: { identity: safe, boundConversationId: cleanConvId, seq },
    };
  }
);

server.registerTool(
  'slack_list_channels',
  {
    title: 'List Joined Slack Channels & DMs',
    description:
      'List Slack channels, private groups, group DMs, and 1:1 DMs that the given identity has joined. Set refresh=true to re-sync users.conversations from Slack.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      kind: z
        .enum(['all', 'public_channel', 'private_channel', 'im', 'mpim'])
        .optional()
        .describe('Filter by channel type.'),
      query: z.string().optional().describe('Case-insensitive substring filter on channel or DM name.'),
      refresh: z.boolean().optional().describe('Re-sync joined channels from Slack API before returning.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;
    if (args.refresh) {
      await syncIdentityWorkspaceUsers(db, ident).catch(() => {});
      db.reconcileAllCachedUserNames();
      await syncIdentityChannels(db, ident);
    }
    const channels = db.listIdentityChannels(ident.id, {
      kind: args.kind || 'all',
      query: args.query || '',
    });
    const text =
      channels.length === 0
        ? `Identity ${ident.id} (@${ident.name}) has not joined any Slack channels yet.`
        : channels
            .map(
              (c) =>
                `- ${c.name} (${c.id}) [${c.kind}] unread=${c.unread_count}${c.muted ? ' [muted]' : ''}${c.watched ? ' [watched]' : ''}`
            )
            .join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { identityId: ident.id, channels },
    };
  }
);

server.registerTool(
  'slack_get_active_context',
  {
    title: 'Get Active Sidebar Slack Conversation',
    description:
      'Read the Slack channel/DM and optional thread currently active for the given identity, including recent messages and Sidecar health.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
      refresh: z.boolean().optional().describe('Also fetch latest messages from Slack API right now.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const limit = args.limit ?? 30;
    const channel = resolveIdentityChannel(db, ident.id);
    if (!channel) {
      return {
        content: [
          {
            type: 'text',
            text: `Identity ${ident.id} (@${ident.name}) has no joined Slack channels yet.`,
          },
        ],
        structuredContent: {
          identityId: ident.id,
          activeView: { channelId: null, threadTs: null },
          channel: null,
          messages: [],
          sidecar: getSidecarHealth(db),
        },
      };
    }

    const lease = db.getIdentityLease(ident.id, { ttlMs: LEASE_TTL_MS });
    const lastView = db.getLastIdentityView(ident.id);
    const threadTs =
      lease?.active && lease.active_channel_id === channel.id
        ? lease.active_thread_ts || null
        : lastView?.channelId === channel.id
          ? lastView.threadTs || null
          : null;

    if (args.refresh) {
      await syncIdentityChannelHistory(db, cfg, ident, channel.id, { limit });
      if (threadTs) {
        await syncIdentityThreadReplies(db, cfg, ident, channel.id, threadTs);
      }
    }

    const messages = threadTs
      ? db.listThreadMessages(channel.id, threadTs, { limit })
      : db.listMessages(channel.id, { limit });

    const sidecar = getSidecarHealth(db);
    const header = `Identity: ${ident.id} (@${ident.name}) | Sidecar: ${sidecar.running ? 'running' : sidecar.status}`;
    const body = formatMessagesMarkdown(channel, messages, threadTs);

    return {
      content: [{ type: 'text', text: `${header}\n${body}` }],
      structuredContent: {
        identityId: ident.id,
        activeView: { channelId: channel.id, threadTs },
        channel,
        messages,
        sidecar,
      },
    };
  }
);

server.registerTool(
  'slack_read_messages',
  {
    title: 'Read Slack Channel Messages',
    description: 'Read messages from a Slack channel or DM joined by the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      channelId: z.string().optional().describe('Slack channel or DM ID.'),
      channelName: z.string().optional().describe('Channel or DM display name (e.g. eng-incidents).'),
      limit: z.number().int().min(1).max(150).optional().describe('Max messages to return (default 40).'),
      sinceTs: z.string().optional().describe('Only return messages newer than this Slack ts.'),
      refresh: z.boolean().optional().describe('Fetch fresh history from Slack API before reading.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;
    const channel = resolveIdentityChannel(db, ident.id, {
      channelId: args.channelId,
      channelName: args.channelName,
    });
    if (!channel) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Channel not found in identity ${ident.id} joined channels. Call slack_list_channels to inspect joined channels.`,
          },
        ],
      };
    }

    const limit = args.limit ?? 40;
    if (args.refresh) {
      await syncIdentityChannelHistory(db, cfg, ident, channel.id, {
        limit,
        oldest: args.sinceTs || null,
      });
    }
    const messages = db.listMessages(channel.id, { limit, sinceTs: args.sinceTs || null });
    return {
      content: [{ type: 'text', text: formatMessagesMarkdown(channel, messages) }],
      structuredContent: { identityId: ident.id, channel, messages },
    };
  }
);

server.registerTool(
  'slack_read_thread',
  {
    title: 'Read Slack Thread',
    description: 'Read all replies in a Slack thread within a channel joined by the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      channelId: z.string().describe('Slack channel ID containing the thread.'),
      threadTs: z.string().describe('Parent message ts of the thread.'),
      refresh: z.boolean().optional().describe('Fetch fresh replies from Slack API before returning.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;
    const channel = db.getIdentityChannel(ident.id, args.channelId);
    if (!channel) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Channel ${args.channelId} is not joined by identity ${ident.id}.`,
          },
        ],
      };
    }

    if (args.refresh) {
      await syncIdentityWorkspaceUsers(db, ident).catch(() => {});
      db.reconcileAllCachedUserNames();
    }
    const messages = args.refresh
      ? await syncIdentityThreadReplies(db, cfg, ident, args.channelId, args.threadTs)
      : db.listThreadMessages(args.channelId, args.threadTs);

    return {
      content: [{ type: 'text', text: formatMessagesMarkdown(channel, messages, args.threadTs) }],
      structuredContent: {
        identityId: ident.id,
        channel,
        threadTs: args.threadTs,
        messages,
      },
    };
  }
);

server.registerTool(
  'slack_search_messages',
  {
    title: 'Search Slack Messages',
    description:
      'Search Slack messages within channels joined by the specified identity (or via Slack search.messages API when kind=user and useSlackApi=true).',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      query: z.string().min(1).describe('Search query string.'),
      channelId: z.string().optional().describe('Optional joined channel ID filter.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default 20).'),
      useSlackApi: z
        .boolean()
        .optional()
        .describe('Query Slack search.messages API directly (only supported for kind=user).'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    if (args.useSlackApi && ident.kind !== 'user') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Identity ${ident.id} is a Bot and does not support Slack search.messages API; omit useSlackApi or set useSlackApi=false to search local cache.`,
          },
        ],
      };
    }

    const res = await searchMessagesAsIdentity(db, cfg, ident, args.query, {
      channelId: args.channelId || null,
      count: args.limit ?? 20,
      useSlackApi: Boolean(args.useSlackApi),
    });
    const text =
      res.results.length === 0
        ? `No messages matched "${args.query}" for identity ${ident.id}.`
        : res.results
            .map(
              (r) =>
                `- [#${r.channel_name || r.channel_id} | ${formatSlackTs(r.ts)}] ${r.user_name}: ${r.text} (ts=${r.ts})`
            )
            .join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { identityId: ident.id, ...res },
    };
  }
);

server.registerTool(
  'slack_send_message',
  {
    title: 'Send Slack Message',
    description:
      'Send a message or thread reply as the specified Slack identity (Bot or human user). Plain @name/@alias/@here/@channel mentions automatically resolve to real Slack mentions.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      channelId: z.string().describe('Target Slack channel or DM ID.'),
      text: z.string().min(1).describe('Message text to send.'),
      threadTs: z.string().optional().describe('Optional thread parent ts to reply inside a thread.'),
      quoteTs: z
        .string()
        .optional()
        .describe('Optional ts of an existing message in the same channel to quote as a Slack blockquote.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    let finalText = args.text;
    if (args.quoteTs) {
      const quotedMsg = db.getMessage(args.channelId, args.quoteTs);
      if (quotedMsg) {
        finalText = formatQuotedText(quotedMsg, args.text);
      }
    }

    const sent = await postMessageAsIdentity(db, cfg, ident, {
      channelId: args.channelId,
      text: finalText,
      threadTs: args.threadTs || null,
      source: 'agent_sent',
    });

    return {
      content: [
        {
          type: 'text',
          text: `Sent message as ${ident.id} (@${ident.name}) to ${args.channelId}${args.threadTs ? ` (thread ${args.threadTs})` : ''} at ts=${sent.ts}.`,
        },
      ],
      structuredContent: { identityId: ident.id, message: sent },
    };
  }
);

server.registerTool(
  'slack_delete_message',
  {
    title: 'Recall / Delete Slack Message',
    description:
      'Recall (delete) a Slack message or thread reply sent by the specified identity via chat.delete and synchronize the local SQLite cache.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      channelId: z.string().describe('Slack channel or DM ID.'),
      ts: z.string().describe('Timestamp (ts) of the message to recall/delete.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const result = await deleteMessageAsIdentity(db, cfg, ident, {
      channelId: args.channelId,
      ts: args.ts,
    });
    return {
      content: [
        {
          type: 'text',
          text: `Recalled message ${args.ts} in ${args.channelId} as ${ident.id} (localDeleted=${result.deleted}).`,
        },
      ],
      structuredContent: { identityId: ident.id, ...result },
    };
  }
);

server.registerTool(
  'slack_set_channel_mute',
  {
    title: 'Mute or Unmute a Joined Channel',
    description: 'Mute or unmute automatic wakeup notifications on a joined channel for the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      channelId: z.string().optional().describe('Slack channel or DM ID.'),
      channelName: z.string().optional().describe('Slack channel or DM name.'),
      muted: z.boolean().describe('Set true to mute, false to unmute.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const channel = resolveIdentityChannel(db, ident.id, {
      channelId: args.channelId,
      channelName: args.channelName,
    });
    if (!channel) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Channel not found in identity ${ident.id} joined channels.`,
          },
        ],
      };
    }

    const updated = db.setIdentityChannelMuted(ident.id, channel.id, args.muted);
    return {
      content: [
        {
          type: 'text',
          text: `${updated.name} (${updated.id}) for ${ident.id} muted=${updated.muted}.`,
        },
      ],
      structuredContent: { identityId: ident.id, channel: updated },
    };
  }
);

server.registerTool(
  'slack_set_watch_channel',
  {
    title: 'Watch or Unwatch a Slack Channel',
    description:
      'Toggle the starred/watched flag on a joined Slack channel or DM for the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID (required when multiple identities exist).'),
      channelId: z.string().optional().describe('Slack channel or DM ID.'),
      channelName: z.string().optional().describe('Slack channel or DM name.'),
      watched: z.boolean().describe('Set true to watch/star, false to unwatch.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const channel = resolveIdentityChannel(db, ident.id, {
      channelId: args.channelId,
      channelName: args.channelName,
    });
    if (!channel) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Channel not found in identity ${ident.id} joined channels.`,
          },
        ],
      };
    }

    const updated = db.setIdentityChannelWatched(ident.id, channel.id, args.watched);
    const watchedChannels = db
      .listIdentityChannels(ident.id)
      .filter((c) => c.watched)
      .map((c) => ({ id: c.id, name: c.name, kind: c.kind }));
    return {
      content: [
        {
          type: 'text',
          text: `${updated.name} (${updated.id}) for ${ident.id} watched=${updated.watched}. Total watched: ${watchedChannels.length}.`,
        },
      ],
      structuredContent: { identityId: ident.id, channel: updated, watchedChannels },
    };
  }
);

server.registerTool(
  'slack_sidecar_status',
  {
    title: 'Get Slack Sidecar Status & Inbox Logs',
    description:
      'Inspect the Slack Realtime Sidecar heartbeat, agentapi readiness, identity pool health, and recent identity_inbox delivery logs (without exposing tokens).',
    inputSchema: {
      identityId: z.string().optional().describe('Optional identity ID filter for inbox logs.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();

    const sidecar = getSidecarHealth(db);
    const agentApi = getAgentApiResolution();
    const safeConfig = getSafeConfigSummary(cfg);
    const identities = buildRuntimeIdentities(db, cfg);
    const inboxLogs = args.identityId
      ? db.listIdentityInbox(String(args.identityId).trim().toLowerCase(), { limit: 15 })
      : identities.length > 0
        ? identities
            .flatMap((i) => db.listIdentityInbox(i.id, { limit: 6 }))
            .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
            .slice(0, 15)
        : [];

    const text = [
      `Sidecar status: ${sidecar.status} (running=${sidecar.running}, mode=live, poll=${safeConfig.pollIntervalSec}s)`,
      `agentapi: found=${agentApi.found} (${agentApi.bin}, source=${agentApi.source})`,
      `App Factory configured: ${safeConfig.appFactory.configured}`,
      `Identities (${identities.length}): ${identities.map((i) => `${i.id}[${i.kind}:@${i.name}, ch=${i.channelCount}, conv=${i.boundConversationId || 'none'}]`).join(', ') || 'none'}`,
      `Recent inbox (${inboxLogs.length}): ${inboxLogs.map((w) => `[${w.status}/${w.delivery_mode || '-'}] ${w.identity_id} ${w.channel_id} (${w.matched_rule})`).join('; ') || 'none'}`,
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        sidecar,
        agentApi,
        config: safeConfig,
        identities,
        inboxLogs,
      },
    };
  }
);

server.registerTool(
  'slack_get_config',
  {
    title: 'Get Slack Sidebar Config & Capabilities',
    description:
      'Inspect all non-secret Slack Sidebar configuration options, schema definitions, identity summaries, masked token status, and full capabilities catalog.',
    inputSchema: {
      identityId: z.string().optional().describe('Optional identity ID to highlight.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();

    const configWithSchema = getConfigWithSchema(cfg);
    const identities = buildRuntimeIdentities(db, cfg);
    const sidecar = getSidecarHealth(db);
    const agentApi = getAgentApiResolution();
    const target = args.identityId
      ? identities.find((i) => i.id === String(args.identityId).trim().toLowerCase()) || null
      : null;

    const text = [
      `Config file: ${configWithSchema.configPath}`,
      `Schema v3 | Mode: Live | Poll: ${cfg.pollIntervalSec}s | App Factory: ${configWithSchema.values.appFactory.configured}`,
      `Identities (${identities.length}): ${identities.map((i) => `${i.id}(${i.kind}:@${i.name}, scope=${i.listenScope}, maxHops=${i.wakeup.maxAutomatedHops})`).join(', ') || 'none'}`,
      target ? `Selected identity ${target.id}: ${JSON.stringify(target)}` : '',
      `Exposed model tools: ${CAPABILITIES_CATALOG.tools.map((t) => t.name).join(', ')}`,
    ]
      .filter(Boolean)
      .join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        ...configWithSchema,
        identities,
        selectedIdentity: target,
        sidecar,
        agentApi,
        capabilities: CAPABILITIES_CATALOG,
      },
    };
  }
);

server.registerTool(
  'slack_update_config',
  {
    title: 'Update Slack Sidebar Non-Secret Config',
    description:
      'Update non-secret global or per-identity Slack Sidebar configuration options (pollIntervalSec, listenScope, aliases, enabled, wakeup rules, maxAutomatedHops). Secret tokens and appFactory are never writable by model tools.',
    inputSchema: {
      identityId: z.string().optional().describe('Target Slack identity ID for per-identity settings.'),
      pollIntervalSec: z
        .number()
        .int()
        .min(3)
        .max(60)
        .optional()
        .describe('Polling interval in seconds (3-60).'),
      listenScope: z
        .enum(['all_joined', 'active_only'])
        .optional()
        .describe('Channel listening scope for the target identity.'),
      aliases: z
        .union([z.array(z.string()), z.string()])
        .optional()
        .describe('Optional mention aliases for the target identity.'),
      enabled: z.boolean().optional().describe('Enable or disable the target identity.'),
      wakeup: z
        .object({
          enabled: z.boolean().optional(),
          triggerOnMention: z.boolean().optional(),
          triggerOnSelfMention: z.boolean().optional(),
          triggerOnDirectMessage: z.boolean().optional(),
          triggerOnAllMessages: z.boolean().optional(),
          triggerKeywords: z.union([z.array(z.string()), z.string()]).optional(),
          maxAutomatedHops: z.number().int().min(0).max(100).optional(),
          cooldownSec: z.number().int().min(0).max(3600).optional(),
          autoHandshake: z.boolean().optional(),
        })
        .optional()
        .describe('Per-identity wakeup rule settings.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    let cfg = loadConfig();

    const globalPatch = {};
    if (args.pollIntervalSec !== undefined) globalPatch.pollIntervalSec = args.pollIntervalSec;
    if (Object.keys(globalPatch).length > 0) {
      cfg = saveConfig(globalPatch);
    }

    const hasIdentityFields =
      args.listenScope !== undefined ||
      args.aliases !== undefined ||
      typeof args.enabled === 'boolean' ||
      (args.wakeup && typeof args.wakeup === 'object');

    let updatedIdentity = null;
    if (hasIdentityFields) {
      const targetId = args.identityId
        ? String(args.identityId).trim().toLowerCase()
        : cfg.identities.length === 1
          ? cfg.identities[0].id
          : '';
      const target = targetId ? getIdentityById(cfg, targetId) : null;
      if (!target) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Specify a valid identityId to update per-identity settings. Call slack_list_identities first.',
            },
          ],
        };
      }

      const idPatch = { id: target.id };
      if (args.listenScope !== undefined) idPatch.listenScope = args.listenScope;
      if (args.aliases !== undefined) idPatch.aliases = args.aliases;
      if (typeof args.enabled === 'boolean') idPatch.enabled = args.enabled;
      if (args.wakeup && typeof args.wakeup === 'object') {
        const w = {};
        if (typeof args.wakeup.enabled === 'boolean') w.enabled = args.wakeup.enabled;
        if (typeof args.wakeup.triggerOnMention === 'boolean') {
          w.triggerOnMention = args.wakeup.triggerOnMention;
        } else if (typeof args.wakeup.triggerOnSelfMention === 'boolean') {
          w.triggerOnMention = args.wakeup.triggerOnSelfMention;
        }
        if (typeof args.wakeup.triggerOnDirectMessage === 'boolean') {
          w.triggerOnDirectMessage = args.wakeup.triggerOnDirectMessage;
        }
        if (typeof args.wakeup.triggerOnAllMessages === 'boolean') {
          w.triggerOnAllMessages = args.wakeup.triggerOnAllMessages;
        }
        if (args.wakeup.triggerKeywords !== undefined) {
          w.triggerKeywords = args.wakeup.triggerKeywords;
        }
        if (args.wakeup.maxAutomatedHops !== undefined) {
          w.maxAutomatedHops = args.wakeup.maxAutomatedHops;
        }
        if (args.wakeup.cooldownSec !== undefined) w.cooldownSec = args.wakeup.cooldownSec;
        if (typeof args.wakeup.autoHandshake === 'boolean') {
          w.autoHandshake = args.wakeup.autoHandshake;
        }
        idPatch.wakeup = w;
      }

      const res = upsertIdentityConfig(idPatch);
      cfg = res.config;
      updatedIdentity = getSafeIdentitySummary(res.identity);
    }

    const seq = db.bumpSyncSeq();
    const safe = getSafeConfigSummary(cfg);
    return {
      content: [
        {
          type: 'text',
          text: `Updated Slack Sidebar config (seq=${seq}, mode=Live, poll=${safe.pollIntervalSec}s${updatedIdentity ? `, identity=${updatedIdentity.id}` : ''}).`,
        },
      ],
      structuredContent: {
        config: safe,
        updatedIdentity,
        sidecar: getSidecarHealth(db),
        seq,
      },
    };
  }
);

// 4. App-Only Tools (hidden from model, called by the MCP App UI)

server.registerTool(
  'app_get_bootstrap',
  {
    title: 'App Bootstrap',
    description: 'Internal UI bootstrap state for Slack Sidebar.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string().optional(),
      conversationId: z.string().optional(),
      refresh: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const paneId = args.paneId ? String(args.paneId).trim() : '';

    let targetIdentityId = args.identityId ? String(args.identityId).trim().toLowerCase() : null;
    if (!targetIdentityId && args.conversationId) {
      const matched = (cfg.identities || []).find(
        (i) => i.boundConversationId === String(args.conversationId).trim()
      );
      if (matched) targetIdentityId = matched.id;
    }
    if (!targetIdentityId && paneId) {
      const existingLease = db.findIdentityLeaseByPane(paneId, { ttlMs: LEASE_TTL_MS });
      if (existingLease) targetIdentityId = existingLease.identity_id;
    }

    if (targetIdentityId) {
      const ident = getIdentityById(cfg, targetIdentityId);
      if (!ident) {
        targetIdentityId = null;
      } else if (paneId) {
        const claim = db.claimIdentityLease(ident.id, paneId, {
          force: false,
          ttlMs: LEASE_TTL_MS,
        });
        if (!claim.ok) {
          targetIdentityId = null;
        }
      }
      if (targetIdentityId && args.refresh && ident?.accessToken) {
        await syncIdentityWorkspaceUsers(db, ident).catch(() => {});
        db.reconcileAllCachedUserNames();
        await syncIdentityChannels(db, ident).catch(() => {});
      }
    }

    const state = await buildUiState(db, loadConfig(), {
      paneId: paneId || null,
      identityId: targetIdentityId,
      limit: 60,
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_bind_pane_identity',
  {
    title: 'App Bind Pane Identity',
    description: 'Bind this sidebar pane to an existing Slack identity via exclusive lease.',
    inputSchema: {
      paneId: z.string(),
      identityId: z.string(),
      force: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }],
      };
    }

    const claim = db.claimIdentityLease(identity.id, args.paneId, {
      force: Boolean(args.force),
      ttlMs: LEASE_TTL_MS,
    });
    if (!claim.ok) {
      return {
        content: [{ type: 'text', text: 'conflict' }],
        structuredContent: {
          bound: false,
          conflict: claim.holder,
          identities: buildRuntimeIdentities(db, cfg),
          seq: db.getSyncSeq(),
        },
      };
    }

    if (identity.accessToken) {
      if (db.listIdentityChannels(identity.id).length === 0) {
        await syncIdentityChannels(db, identity).catch(() => {});
      }
    }

    const state = await buildUiState(db, loadConfig(), {
      paneId: args.paneId,
      identityId: identity.id,
      limit: 60,
    });
    const handshakePrompt =
      identity.wakeup?.autoHandshake !== false ? buildIdentityHandshakePrompt(identity) : '';

    return {
      content: [{ type: 'text', text: 'bound' }],
      structuredContent: {
        bound: true,
        takenOver: Boolean(claim.takenOver),
        handshakePrompt,
        ...state,
      },
    };
  }
);

server.registerTool(
  'app_unbind_pane_identity',
  {
    title: 'App Unbind Pane Identity',
    description:
      'Release this pane lease and return to the identity onboarding/pool view (optionally clearing background conversation binding).',
    inputSchema: {
      paneId: z.string(),
      identityId: z.string().optional(),
      clearBoundConversation: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const targetIdentityId = args.identityId
      ? String(args.identityId).trim()
      : db.findIdentityLeaseByPane(args.paneId, { ttlMs: LEASE_TTL_MS })?.identity_id || '';
    const currentLease = targetIdentityId
      ? db.getIdentityLease(targetIdentityId, { ttlMs: LEASE_TTL_MS })
      : null;
    const canClearBound = !currentLease?.active || currentLease.pane_id === args.paneId;

    if (targetIdentityId) {
      db.releaseIdentityLease(targetIdentityId, args.paneId);
    }

    if (
      args.clearBoundConversation === true &&
      canClearBound &&
      targetIdentityId &&
      getIdentityById(loadConfig(), targetIdentityId)
    ) {
      upsertIdentityConfig({ id: targetIdentityId, clearBoundConversation: true });
      db.bumpSyncSeq();
    }

    const state = await buildUiState(db, loadConfig(), {
      paneId: args.paneId,
      identityId: null,
    });
    return {
      content: [{ type: 'text', text: 'unbound' }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_get_bot_manifest',
  {
    title: 'App Get Bot Manifest YAML',
    description: 'Generate a copyable Slack Bot App YAML manifest and creation URL.',
    inputSchema: {
      name: z.string().optional(),
      includeOAuthRedirect: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const botName = String(args.name || 'Antigravity Agent').trim() || 'Antigravity Agent';
    const manifestOpts = {
      name: botName,
      displayName: botName,
      includeOAuthRedirect: Boolean(args.includeOAuthRedirect),
    };
    const yaml = formatBotManifestYaml(manifestOpts);
    const createAppUrl = buildCreateBotAppUrl(manifestOpts);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        name: botName,
        yaml,
        createAppUrl,
        createAppFallbackUrl: 'https://api.slack.com/apps?new_app=1',
      },
    };
  }
);

server.registerTool(
  'app_add_bot_token',
  {
    title: 'App Add or Update Bot Token',
    description: 'Validate an xoxb- Slack Bot Token via auth.test, store it in config.json, and bind it to this pane.',
    inputSchema: {
      paneId: z.string(),
      name: z.string().optional(),
      botToken: z.string().min(1),
      existingIdentityId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cleanToken = String(args.botToken || '').trim();
    if (!cleanToken.startsWith('xoxb-')) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Bot Token 必须以 xoxb- 开头' }],
      };
    }

    const verified = await verifyIdentityToken(cleanToken);
    const cleanName = String(args.name || '').trim();
    const resolvedName = cleanName || verified.userName || 'Slack Bot';

    const { config: nextCfg, identity } = upsertIdentityConfig({
      id: args.existingIdentityId || undefined,
      kind: 'bot',
      name: resolvedName,
      handle: verified.userName || resolvedName,
      teamId: verified.teamId,
      teamName: verified.teamName,
      userId: verified.userId,
      botId: verified.botId,
      accessToken: cleanToken,
      refreshToken: '',
      tokenExpiresAt: 0,
      enabled: true,
    });

    db.setKv(`identity_auth_notice:${identity.id}`, null);
    db.claimIdentityLease(identity.id, args.paneId, {
      force: true,
      ttlMs: LEASE_TTL_MS,
    });

    await syncIdentityWorkspaceUsers(db, identity).catch(() => {});
    db.reconcileAllCachedUserNames();
    const syncRes = await syncIdentityChannels(db, identity).catch(() => ({ channels: [] }));
    const channels = syncRes.channels || [];
    const initialChannel = channels.find((c) => c.kind !== 'im') || null;
    if (initialChannel) {
      db.setLastIdentityView(identity.id, initialChannel.id, null);
      db.claimIdentityLease(identity.id, args.paneId, {
        force: true,
        activeChannelId: initialChannel.id,
        activeThreadTs: null,
        ttlMs: LEASE_TTL_MS,
      });
      await syncIdentityChannelHistory(db, nextCfg, identity, initialChannel.id, {
        limit: 40,
        syncUpdatedThreads: false,
        retries: 0,
        timeoutMs: 8000,
      }).catch(() => {});
    }

    db.bumpSyncSeq();
    const state = await buildUiState(db, loadConfig(), {
      paneId: args.paneId,
      identityId: identity.id,
      limit: 60,
    });
    const handshakePrompt =
      identity.wakeup?.autoHandshake !== false ? buildIdentityHandshakePrompt(identity) : '';

    return {
      content: [{ type: 'text', text: `added:${identity.id}` }],
      structuredContent: {
        ...state,
        addedIdentityId: identity.id,
        handshakePrompt,
      },
    };
  }
);

async function startUserOAuthHandler(args = {}) {
  const db = getDb();
  const oauthStatus = await oauthManager.start({
    kind: 'user',
    paneId: args.paneId || '',
  });
  const cfg = loadConfig();
  db.bumpSyncSeq();
  return {
    content: [{ type: 'text', text: 'oauth_waiting' }],
    structuredContent: {
      oauthStatus,
      config: getSafeConfigSummary(cfg),
      seq: db.getSyncSeq(),
    },
  };
}

server.registerTool(
  'app_start_user_oauth',
  {
    title: 'App Start Human User PKCE Login',
    description: 'Start local loopback PKCE OAuth 2.0 flow for a human Slack account.',
    inputSchema: {
      paneId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  startUserOAuthHandler
);

server.registerTool(
  'app_start_oauth',
  {
    title: 'App Start Slack PKCE Login (Compat)',
    description: 'Alias of app_start_user_oauth for PKCE human user login.',
    inputSchema: {
      paneId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  startUserOAuthHandler
);

server.registerTool(
  'app_save_app_factory',
  {
    title: 'App Save Slack App Factory Credentials',
    description: 'Save or validate Slack App Configuration Token / Refresh Token for automated Bot creation.',
    inputSchema: {
      configToken: z.string().optional(),
      configRefreshToken: z.string().optional(),
      clear: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    if (args.clear === true) {
      const nextCfg = saveAppFactoryConfig({ clear: true });
      db.setKv('factory_auth_notice', null);
      const seq = db.bumpSyncSeq();
      return {
        content: [{ type: 'text', text: 'cleared' }],
        structuredContent: {
          appFactory: getSafeAppFactorySummary(nextCfg.appFactory, null),
          seq,
        },
      };
    }

    const cleanRefresh = String(args.configRefreshToken || '').trim();
    const cleanToken = String(args.configToken || '').trim();
    let nextCfg;

    if (cleanRefresh) {
      const rotated = await rotateSlackConfigToken({ refreshToken: cleanRefresh });
      nextCfg = saveAppFactoryConfig({
        configToken: rotated.configToken,
        configRefreshToken: rotated.configRefreshToken,
        expiresAt: rotated.expiresAt,
        teamId: rotated.teamId,
        userId: rotated.userId,
      });
    } else if (cleanToken) {
      nextCfg = saveAppFactoryConfig({
        configToken: cleanToken,
      });
    } else {
      return {
        isError: true,
        content: [{ type: 'text', text: '请填写 Slack App Configuration Refresh Token (xoxe-1-)' }],
      };
    }

    db.setKv('factory_auth_notice', null);
    const seq = db.bumpSyncSeq();
    return {
      content: [{ type: 'text', text: 'saved' }],
      structuredContent: {
        appFactory: getSafeAppFactorySummary(nextCfg.appFactory, null),
        seq,
      },
    };
  }
);

server.registerTool(
  'app_create_bot_via_factory',
  {
    title: 'App Create Bot via Slack App Factory',
    description: 'Create a dedicated Slack Bot App via apps.manifest.create and start OAuth install flow.',
    inputSchema: {
      paneId: z.string(),
      name: z.string().min(1),
      displayName: z.string().optional(),
      allowDuplicate: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const botName = String(args.name || '').trim().replace(/^@+/, '');
    const displayName = String(args.displayName || botName).trim().replace(/^@+/, '');
    const nameCheck = validateNewBotEnglishName(botName);
    if (!nameCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: nameCheck.error }],
      };
    }
    if (args.displayName !== undefined) {
      const displayCheck = validateNewBotEnglishName(displayName);
      if (!displayCheck.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: displayCheck.error }],
        };
      }
    }
    const normalizeBotNameKey = (value) =>
      String(value || '')
        .trim()
        .replace(/^@+/, '')
        .toLowerCase();

    if (args.allowDuplicate !== true) {
      const cfg = loadConfig();
      const targetKeys = new Set(
        [normalizeBotNameKey(botName), normalizeBotNameKey(displayName)].filter(Boolean)
      );
      const duplicate = cfg.identities.find((item) => {
        if (item.kind !== 'bot') return false;
        const nameKey = normalizeBotNameKey(item.name);
        const handleKey = normalizeBotNameKey(item.handle);
        return (nameKey && targetKeys.has(nameKey)) || (handleKey && targetKeys.has(handleKey));
      });
      if (duplicate) {
        const runtimeIdentities = buildRuntimeIdentities(db, cfg);
        return {
          content: [{ type: 'text', text: 'duplicate_bot_name' }],
          structuredContent: {
            duplicate: true,
            existingIdentity: runtimeIdentities.find((i) => i.id === duplicate.id) || null,
            identities: runtimeIdentities,
            seq: db.getSyncSeq(),
          },
        };
      }
    }

    const created = await createSlackBotAppFromManifest(db, {
      name: botName,
      displayName,
    });
    const oauthStatus = await oauthManager.start({
      kind: 'bot',
      clientId: created.clientId,
      clientSecret: created.clientSecret,
      appId: created.appId,
      paneId: args.paneId,
      requestedName: displayName,
    });
    db.bumpSyncSeq();
    return {
      content: [{ type: 'text', text: 'oauth_waiting' }],
      structuredContent: {
        oauthStatus,
        appId: created.appId,
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_reauth_identity_oauth',
  {
    title: 'App Re-authorize Identity via OAuth',
    description: 'Start OAuth re-authorization for an existing Bot (created by App Factory) or human Slack identity.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return { isError: true, content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }] };
    }
    if (identity.kind === 'bot' && (!identity.clientId || !identity.clientSecret)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: '该 Bot 是通过手动粘贴 xoxb- 接入的，请在「设置」中直接粘贴新的 xoxb- Token 更新。',
          },
        ],
      };
    }

    const oauthStatus = await oauthManager.start({
      kind: identity.kind,
      ...(identity.kind === 'bot'
        ? { clientId: identity.clientId, clientSecret: identity.clientSecret, appId: identity.appId }
        : {}),
      paneId: args.paneId || '',
      requestedName: identity.name,
      existingIdentityId: identity.id,
    });
    db.bumpSyncSeq();
    return {
      content: [{ type: 'text', text: 'oauth_waiting' }],
      structuredContent: {
        oauthStatus,
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_get_oauth_status',
  {
    title: 'App Poll OAuth Status',
    description: 'Internal UI poller checking whether browser OAuth callback has succeeded.',
    inputSchema: {
      paneId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const oauthStatus = oauthManager.getStatus();
    if (oauthStatus.status === 'succeeded') {
      const cfg = loadConfig();
      const targetId = oauthStatus.account?.identityId || null;
      const ident = targetId ? getIdentityById(cfg, targetId) : null;
      const state = await buildUiState(db, cfg, {
        paneId: args.paneId || oauthStatus.paneId || null,
        identityId: targetId,
        limit: 60,
      });
      const handshakePrompt =
        ident && ident.wakeup?.autoHandshake !== false
          ? buildIdentityHandshakePrompt(ident)
          : '';
      return {
        content: [{ type: 'text', text: 'succeeded' }],
        structuredContent: {
          ...state,
          oauthStatus,
          handshakePrompt,
        },
      };
    }
    return {
      content: [{ type: 'text', text: oauthStatus.status }],
      structuredContent: {
        oauthStatus,
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_cancel_oauth',
  {
    title: 'App Cancel OAuth Login',
    description: 'Internal UI action to cancel active local OAuth listener.',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const oauthStatus = oauthManager.cancel();
    return {
      content: [{ type: 'text', text: 'cancelled' }],
      structuredContent: { oauthStatus },
    };
  }
);

server.registerTool(
  'app_remove_identity',
  {
    title: 'App Remove Slack Identity',
    description: 'Remove an identity from the local pool and purge its leases, channel memberships, and inbox.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cleanId = String(args.identityId || '').trim().toLowerCase();
    const nextCfg = removeIdentityConfig(cleanId);
    db.purgeIdentityState(cleanId);
    const state = await buildUiState(db, nextCfg, {
      paneId: args.paneId || null,
      identityId: null,
    });
    return {
      content: [{ type: 'text', text: `removed:${cleanId}` }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_select_view',
  {
    title: 'App Select Channel/Thread',
    description: 'Switch active channel or thread for the bound identity.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string().optional(),
      channelId: z.string(),
      threadTs: z.string().nullable().optional(),
      refresh: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const threadTs = args.threadTs || null;
    const activeView = db.setLastIdentityView(ident.id, args.channelId, threadTs);
    if (args.paneId) {
      db.touchIdentityLease(ident.id, args.paneId, {
        activeChannelId: args.channelId,
        activeThreadTs: threadTs,
        ttlMs: LEASE_TTL_MS,
      });
    }
    db.markIdentityChannelRead(ident.id, args.channelId);

    let messages;
    let threadMessages = [];
    let syncWarning = '';

    if (threadTs) {
      messages = db.listMessages(args.channelId, { limit: 60 });
      if (args.refresh) {
        try {
          threadMessages = await syncIdentityThreadReplies(
            db,
            cfg,
            ident,
            args.channelId,
            threadTs,
            { retries: 0, timeoutMs: 8000 }
          );
        } catch (err) {
          syncWarning = err.message;
          threadMessages = db.listThreadMessages(args.channelId, threadTs);
        }
      } else {
        threadMessages = db.listThreadMessages(args.channelId, threadTs);
      }
    } else {
      const lastSync = lastWorkspaceUserSyncByIdentity.get(ident.id) || 0;
      if (args.refresh && Date.now() - lastSync > 5 * 60 * 1000) {
        await syncIdentityWorkspaceUsers(db, ident).catch(() => {});
        db.reconcileAllCachedUserNames();
        lastWorkspaceUserSyncByIdentity.set(ident.id, Date.now());
      }
      if (args.refresh || db.listMessages(args.channelId, { limit: 1 }).length === 0) {
        try {
          const synced = await syncIdentityChannelHistory(db, cfg, ident, args.channelId, {
            limit: 60,
            syncUpdatedThreads: false,
            retries: 0,
            timeoutMs: 8000,
          });
          messages = synced.messages;
        } catch (err) {
          syncWarning = err.message;
          messages = db.listMessages(args.channelId, { limit: 60 });
        }
      } else {
        messages = db.listMessages(args.channelId, { limit: 60 });
      }
    }

    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        activeView,
        activeChannel: db.getIdentityChannel(ident.id, args.channelId),
        channels: db.listIdentityChannels(ident.id),
        messages,
        threadMessages,
        latestChannelTs: db.getLatestAnyChannelTs(args.channelId),
        selfIdentity: toSelfIdentity(ident),
        seq: db.getSyncSeq(),
        ...(syncWarning ? { syncWarning } : {}),
      },
    };
  }
);

server.registerTool(
  'app_refresh_channels',
  {
    title: 'App Refresh Identity Joined Channels',
    description: 'Force sync users.conversations for the bound identity (used in WaitChannelView).',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return { isError: true, content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }] };
    }

    await syncIdentityChannels(db, identity);

    const state = await buildUiState(db, loadConfig(), {
      paneId: args.paneId || null,
      identityId: identity.id,
      limit: 60,
    });
    return {
      content: [{ type: 'text', text: `channels:${state.channels.length}` }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_list_public_channels',
  {
    title: 'App List Workspace Public Channels',
    description: 'List public channels in the workspace for the bound identity so users can pick one to join.',
    inputSchema: {
      identityId: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }],
      };
    }

    try {
      const res = await listPublicChannelsForIdentity(db, identity);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          publicChannels: res.channels || [],
          publicChannelsError: '',
        },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: 'error' }],
        structuredContent: {
          publicChannels: [],
          publicChannelsError: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
);

server.registerTool(
  'app_join_public_channel',
  {
    title: 'App Join Workspace Public Channel',
    description:
      'Join a public Slack channel via conversations.join (returns missingScope fallback info when Bot lacks channels:join).',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string(),
      channelId: z.string().min(1),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }],
      };
    }

    try {
      const res = await joinPublicChannelAsIdentity(db, identity, args.channelId);
      if (!res.ok && res.missingScope) {
        const handleOrName = identity.handle || identity.name || identity.id;
        return {
          content: [{ type: 'text', text: 'missing_scope' }],
          structuredContent: {
            joined: false,
            missingScope: true,
            neededScope: 'channels:join',
            inviteCommand: `/invite @${handleOrName}`,
            apiError: res.message,
          },
        };
      }
      if (!res.ok) {
        return {
          content: [{ type: 'text', text: 'error' }],
          structuredContent: {
            joined: false,
            apiError: res.message || '加入频道失败',
          },
        };
      }

      await syncIdentityChannels(db, identity, { removeDeparted: false }).catch(() => {});
      db.setLastIdentityView(identity.id, args.channelId, null);
      if (args.paneId) {
        db.touchIdentityLease(identity.id, args.paneId, {
          activeChannelId: args.channelId,
          activeThreadTs: null,
          ttlMs: LEASE_TTL_MS,
        });
      }
      await syncIdentityChannelHistory(db, loadConfig(), identity, args.channelId, {
        limit: 40,
        syncUpdatedThreads: false,
        retries: 0,
        timeoutMs: 8000,
      }).catch(() => {});
      db.bumpSyncSeq();

      const state = await buildUiState(db, loadConfig(), {
        paneId: args.paneId || null,
        identityId: identity.id,
        limit: 60,
      });
      return {
        content: [{ type: 'text', text: `joined:${args.channelId}` }],
        structuredContent: {
          ...state,
          joined: true,
          joinedChannelId: args.channelId,
        },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: 'error' }],
        structuredContent: {
          joined: false,
          apiError: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
);

server.registerTool(
  'app_sync_thread',
  {
    title: 'App Sync Thread Replies',
    description: 'Sync a single thread replies on demand.',
    inputSchema: {
      identityId: z.string().optional(),
      channelId: z.string(),
      threadTs: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    try {
      const threadMessages = await syncIdentityThreadReplies(
        db,
        cfg,
        ident,
        args.channelId,
        args.threadTs,
        { retries: 0, timeoutMs: 8000 }
      );
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          threadMessages,
          messages: db.listMessages(args.channelId, { limit: 60 }),
          synced: true,
          seq: db.getSyncSeq(),
        },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `sync fallback: ${err.message}` }],
        structuredContent: {
          threadMessages: db.listThreadMessages(args.channelId, args.threadTs),
          synced: false,
          rateLimited: err?.slackError === 'ratelimited',
          syncError: err.message,
          seq: db.getSyncSeq(),
        },
      };
    }
  }
);

server.registerTool(
  'app_poll_updates',
  {
    title: 'App Poll Updates',
    description: 'Internal UI incremental poller renewing identity lease and fetching inbox wakeups.',
    inputSchema: {
      paneId: z.string(),
      identityId: z.string().optional(),
      lastSeq: z.number().optional(),
      channelId: z.string().optional(),
      threadTs: z.string().nullable().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const pluginVersion = getPluginVersion();
    const sidecar = getSidecarHealth(db);
    const agentApi = getAgentApiResolution();
    const oauthStatus = oauthManager.getStatus();
    const appFactory = getSafeAppFactorySummary(
      cfg.appFactory,
      db.getKv('factory_auth_notice', null)
    );
    const identities = buildRuntimeIdentities(db, cfg);

    const reqId = String(args.identityId || '').trim().toLowerCase();
    if (!reqId) {
      const changed = args.lastSeq === undefined || Number(args.lastSeq) !== db.getSyncSeq();
      return {
        content: [{ type: 'text', text: changed ? 'updated' : 'unchanged' }],
        structuredContent: {
          changed,
          stage: 'unbound',
          pluginVersion,
          seq: db.getSyncSeq(),
          sidecar,
          agentApi,
          oauthStatus,
          appFactory,
          identities,
          config: getSafeConfigSummary(cfg),
        },
      };
    }

    const boundIdentity = getIdentityById(cfg, reqId);
    if (!boundIdentity) {
      return {
        content: [{ type: 'text', text: 'lease_lost' }],
        structuredContent: {
          leaseLost: true,
          stage: 'unbound',
          pluginVersion,
          seq: db.getSyncSeq(),
          sidecar,
          agentApi,
          oauthStatus,
          appFactory,
          identities,
        },
      };
    }

    const touch = db.touchIdentityLease(boundIdentity.id, args.paneId, {
      activeChannelId: args.channelId,
      activeThreadTs: args.threadTs,
      ttlMs: LEASE_TTL_MS,
    });
    if (!touch.ok) {
      return {
        content: [{ type: 'text', text: 'lease_lost' }],
        structuredContent: {
          leaseLost: true,
          leaseHolder: touch.holder,
          stage: 'unbound',
          pluginVersion,
          seq: db.getSyncSeq(),
          sidecar,
          agentApi,
          oauthStatus,
          appFactory,
          identities,
        },
      };
    }

    const authNotice = db.getKv(`identity_auth_notice:${boundIdentity.id}`, null);
    const pendingWakeups = listDeliverablePaneWakeups(db, boundIdentity);
    const currentSeq = db.getSyncSeq();
    const changed = args.lastSeq === undefined || Number(args.lastSeq) !== currentSeq;

    if (!changed) {
      const targetChannelId = args.channelId || db.getLastIdentityView(boundIdentity.id)?.channelId;
      return {
        content: [{ type: 'text', text: 'unchanged' }],
        structuredContent: {
          changed: false,
          pluginVersion,
          seq: currentSeq,
          sidecar,
          agentApi,
          authNotice,
          appFactory,
          oauthStatus,
          latestChannelTs: targetChannelId ? db.getLatestAnyChannelTs(targetChannelId) : '0',
          pendingWakeups,
        },
      };
    }

    const targetChannelId = args.channelId || db.getLastIdentityView(boundIdentity.id)?.channelId;
    if (targetChannelId) {
      db.markIdentityChannelRead(boundIdentity.id, targetChannelId);
    }

    const state = await buildUiState(db, cfg, {
      paneId: args.paneId,
      identityId: boundIdentity.id,
      limit: 60,
    });
    return {
      content: [{ type: 'text', text: 'updated' }],
      structuredContent: {
        changed: true,
        ...state,
      },
    };
  }
);

server.registerTool(
  'app_claim_inbox_wakeup',
  {
    title: 'App Claim Inbox Wakeup',
    description: 'Atomically claim an identity_inbox item before sending via app.sendMessage.',
    inputSchema: {
      paneId: z.string(),
      identityId: z.string(),
      inboxId: z.number().int().positive(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return {
        content: [{ type: 'text', text: 'not_found' }],
        structuredContent: { claimed: false, reason: 'identity_not_found' },
      };
    }

    const lease = db.getIdentityLease(identity.id, { ttlMs: LEASE_TTL_MS });
    if (!lease?.active || lease.pane_id !== args.paneId) {
      return {
        content: [{ type: 'text', text: 'lease_mismatch' }],
        structuredContent: { claimed: false, reason: 'lease_mismatch' },
      };
    }

    const items = db.listPendingInboxItems(identity.id, {
      statuses: ['pending', 'pending_pane'],
      limit: 30,
    });
    const targetItem = items.find((it) => it.id === args.inboxId);
    if (!targetItem) {
      return {
        content: [{ type: 'text', text: 'not_pending' }],
        structuredContent: { claimed: false, reason: 'already_claimed_or_missing' },
      };
    }

    const cooldownMs = Math.max(0, Number(identity.wakeup?.cooldownSec || 0)) * 1000;
    if (cooldownMs > 0) {
      const lastAt = db.getLastIdentityWakeupAt(identity.id, targetItem.channel_id);
      if (lastAt && Date.now() - lastAt < cooldownMs) {
        return {
          content: [{ type: 'text', text: 'cooldown' }],
          structuredContent: { claimed: false, reason: 'cooldown_active' },
        };
      }
    }

    const claimed = db.tryClaimInboxItem(args.inboxId, {
      deliveryMode: 'pane',
      paneId: args.paneId,
      targetConversationId: identity.boundConversationId || '',
      allowedStatuses: ['pending', 'pending_pane'],
    });
    return {
      content: [{ type: 'text', text: claimed ? 'claimed' : 'duplicate' }],
      structuredContent: { claimed },
    };
  }
);

server.registerTool(
  'app_finish_inbox_wakeup',
  {
    title: 'App Finish Inbox Wakeup',
    description: 'Record sent or failed delivery status for a claimed identity_inbox item.',
    inputSchema: {
      inboxId: z.number().int().positive(),
      status: z.enum(['sent', 'failed']),
      detail: z.string().optional(),
      identityId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    db.finishInboxItem(args.inboxId, args.status, {
      detail: args.detail || '',
      deliveryMode: 'pane',
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        ok: true,
        ...(args.identityId
          ? { inboxItems: db.listIdentityInbox(args.identityId, { limit: 20 }) }
          : {}),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_dismiss_inbox',
  {
    title: 'App Dismiss or Clear Identity Inbox',
    description: 'Dismiss pending/blocked inbox notifications or clear inbox history for an identity.',
    inputSchema: {
      identityId: z.string(),
      ids: z.array(z.number().int().positive()).optional(),
      clearAll: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cleanId = String(args.identityId || '').trim().toLowerCase();
    let changed = 0;
    if (args.clearAll) {
      changed = db.clearIdentityInboxHistory(cleanId);
    } else {
      changed = db.dismissIdentityInbox(cleanId, {
        ids: args.ids || null,
      });
    }
    return {
      content: [{ type: 'text', text: `dismissed:${changed}` }],
      structuredContent: {
        changed,
        inboxItems: db.listIdentityInbox(cleanId, { limit: 20 }),
        blockedThreads: db.listIdentityInbox(cleanId, { statuses: ['blocked_hop_limit'], limit: 10 }),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_send_message',
  {
    title: 'App Send Message',
    description: 'Internal UI action to send a message or thread reply as the bound identity.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string(),
      channelId: z.string(),
      text: z.string().min(1),
      threadTs: z.string().nullable().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const sent = await postMessageAsIdentity(db, cfg, ident, {
      channelId: args.channelId,
      text: args.text,
      threadTs: args.threadTs || null,
      source: 'ui_sent',
    });
    return {
      content: [{ type: 'text', text: `sent:${sent.ts}` }],
      structuredContent: {
        sent,
        messages: db.listMessages(args.channelId, { limit: 60 }),
        threadMessages: args.threadTs ? db.listThreadMessages(args.channelId, args.threadTs) : [],
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_delete_message',
  {
    title: 'App Recall / Delete Message',
    description: 'Internal UI action to recall/delete an own Slack message and refresh channel/thread state.',
    inputSchema: {
      identityId: z.string(),
      channelId: z.string(),
      ts: z.string(),
      threadTs: z.string().nullable().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const result = await deleteMessageAsIdentity(db, cfg, ident, {
      channelId: args.channelId,
      ts: args.ts,
    });
    const closedThread = Boolean(args.threadTs && args.threadTs === args.ts);
    if (closedThread) {
      db.setLastIdentityView(ident.id, args.channelId, null);
    }
    return {
      content: [{ type: 'text', text: `deleted:${args.ts}` }],
      structuredContent: {
        deleted: result.deleted,
        messages: db.listMessages(args.channelId, { limit: 60 }),
        threadMessages:
          args.threadTs && args.threadTs !== args.ts
            ? db.listThreadMessages(args.channelId, args.threadTs)
            : [],
        channels: db.listIdentityChannels(ident.id),
        ...(closedThread ? { activeView: { channelId: args.channelId, threadTs: null } } : {}),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_toggle_mute_channel',
  {
    title: 'App Toggle Mute Channel',
    description: 'Mute or unmute a joined channel for the bound identity.',
    inputSchema: {
      identityId: z.string(),
      channelId: z.string(),
      muted: z.boolean(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const updated = db.setIdentityChannelMuted(args.identityId, args.channelId, args.muted);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        channel: updated,
        activeChannel: updated,
        channels: db.listIdentityChannels(args.identityId),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_toggle_watch_channel',
  {
    title: 'App Toggle Watch Channel',
    description: 'Star/watch or unwatch a joined channel for the bound identity.',
    inputSchema: {
      identityId: z.string(),
      channelId: z.string(),
      watched: z.boolean(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const updated = db.setIdentityChannelWatched(args.identityId, args.channelId, args.watched);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        channel: updated,
        activeChannel: updated,
        channels: db.listIdentityChannels(args.identityId),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_save_identity_settings',
  {
    title: 'App Save Identity & Sync Settings',
    description: 'Save per-identity wakeup/listen/alias settings and global pollIntervalSec.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string().optional(),
      name: z.string().optional(),
      aliases: z.union([z.array(z.string()), z.string()]).optional(),
      enabled: z.boolean().optional(),
      listenScope: z.enum(['all_joined', 'active_only']).optional(),
      pollIntervalSec: z.number().optional(),
      clearBoundConversation: z.boolean().optional(),
      wakeup: z
        .object({
          enabled: z.boolean().optional(),
          triggerOnMention: z.boolean().optional(),
          triggerOnDirectMessage: z.boolean().optional(),
          triggerOnAllMessages: z.boolean().optional(),
          triggerKeywords: z.union([z.array(z.string()), z.string()]).optional(),
          maxAutomatedHops: z.number().optional(),
          cooldownSec: z.number().optional(),
          autoHandshake: z.boolean().optional(),
        })
        .optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    let cfg = loadConfig();

    if (args.pollIntervalSec !== undefined) {
      cfg = saveConfig({ pollIntervalSec: args.pollIntervalSec });
    }

    const targetId = args.identityId ? String(args.identityId).trim().toLowerCase() : null;
    if (targetId && getIdentityById(cfg, targetId)) {
      const patch = { id: targetId };
      if (typeof args.name === 'string' && args.name.trim()) patch.name = args.name.trim();
      if (args.aliases !== undefined) patch.aliases = args.aliases;
      if (typeof args.enabled === 'boolean') patch.enabled = args.enabled;
      if (args.listenScope !== undefined) patch.listenScope = args.listenScope;
      if (args.clearBoundConversation === true) patch.clearBoundConversation = true;
      if (args.wakeup && typeof args.wakeup === 'object') patch.wakeup = args.wakeup;

      const res = upsertIdentityConfig(patch);
      cfg = res.config;
    }

    db.bumpSyncSeq();
    const state = await buildUiState(db, cfg, {
      paneId: args.paneId || null,
      identityId: targetId,
      limit: 60,
    });
    return {
      content: [{ type: 'text', text: 'Settings saved' }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_get_handshake_prompt',
  {
    title: 'App Get Identity Handshake Prompt',
    description: 'Return the local handshake prompt instructing the owning conversation to bind its conversationId.',
    inputSchema: {
      identityId: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return { isError: true, content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }] };
    }
    const prompt = buildIdentityHandshakePrompt(identity);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { identityId: identity.id, prompt },
    };
  }
);

server.registerTool(
  'app_search_messages',
  {
    title: 'App Search Slack Messages',
    description: 'Search cached messages within joined channels of the specified identity or via live Slack workspace search (when kind=user).',
    inputSchema: {
      identityId: z.string().optional(),
      query: z.string(),
      channelId: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      useSlackApi: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) {
      return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    }
    const ident = resolved.identity;

    const cleanQuery = String(args.query || '').trim();
    const limit = args.limit ?? 50;
    if (!cleanQuery) {
      return {
        content: [{ type: 'text', text: 'empty' }],
        structuredContent: {
          query: '',
          channelId: args.channelId || null,
          usedSlackApi: false,
          results: [],
        },
      };
    }

    if (args.useSlackApi && ident.kind === 'user' && ident.accessToken) {
      try {
        const apiRes = await searchMessagesAsIdentity(db, cfg, ident, cleanQuery, {
          channelId: args.channelId || null,
          count: Math.min(50, limit),
          useSlackApi: true,
        });
        return {
          content: [{ type: 'text', text: `api:${apiRes.results.length}` }],
          structuredContent: {
            query: cleanQuery,
            channelId: args.channelId || null,
            usedSlackApi: Boolean(apiRes.usedSlackApi),
            results: apiRes.results || [],
          },
        };
      } catch (err) {
        const fallback = await searchMessagesAsIdentity(db, cfg, ident, cleanQuery, {
          channelId: args.channelId || null,
          count: limit,
          useSlackApi: false,
        });
        return {
          content: [{ type: 'text', text: `fallback:${fallback.results.length}` }],
          structuredContent: {
            query: cleanQuery,
            channelId: args.channelId || null,
            usedSlackApi: false,
            apiError: err instanceof Error ? err.message : String(err),
            results: fallback.results,
          },
        };
      }
    }

    const res = await searchMessagesAsIdentity(db, cfg, ident, cleanQuery, {
      channelId: args.channelId || null,
      count: limit,
      useSlackApi: false,
    });
    return {
      content: [{ type: 'text', text: `cached:${res.results.length}` }],
      structuredContent: {
        query: cleanQuery,
        channelId: args.channelId || null,
        usedSlackApi: false,
        results: res.results,
      },
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

process.on('SIGINT', () => {
  oauthManager.cancel();
  closeDb();
  process.exit(0);
});

process.on('SIGTERM', () => {
  oauthManager.cancel();
  closeDb();
  process.exit(0);
});

main().catch((err) => {
  process.stderr.write(`[slack-mcp] fatal error: ${err?.stack || err?.message}\n`);
  closeDb();
  process.exit(1);
});
