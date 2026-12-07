import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  CONFIG_SCHEMA_DOCS,
  getConfigWithSchema,
  getSafeConfigSummary,
  loadConfig,
  saveConfig,
} from '../shared/config.mjs';
import { closeDb, getDb } from '../shared/db.mjs';
import { ensureDemoData, injectDemoMessage } from '../shared/demo-seed.mjs';
import {
  authTest,
  deleteMessage,
  formatQuotedText,
  postMessage,
  searchSlackApiMessages,
  syncChannelHistory,
  syncChannels,
  syncThreadReplies,
  syncWorkspaceUsers,
} from '../shared/slack-api.mjs';
import { createOAuthSessionManager } from '../shared/oauth.mjs';
import { buildWakeupPrompt, evaluateWakeupMatch } from '../shared/wakeup-matcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
const APP_URI = 'ui://slack-sidebar/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
let lastWorkspaceUserSyncAt = 0;

function getPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '2.1.0');
  } catch {
    return '2.1.0';
  }
}

const oauthManager = createOAuthSessionManager({
  onAuthorized: async ({ userToken, refreshToken, tokenExpiresAt, userId, teamName }) => {
    const db = getDb();
    const authRes = await authTest(userToken).catch(() => null);
    const resolvedTeam = String(authRes?.team || teamName || '').trim();
    const nextCfg = saveConfig({
      userToken,
      refreshToken: refreshToken || '',
      tokenExpiresAt: tokenExpiresAt || 0,
      demoMode: false,
      teamName: resolvedTeam,
    });
    db.setKv('auth_notice', null);
    db.deleteDemoData();

    const resolvedUserId = String(authRes?.user_id || userId || '').trim();
    const fallbackName = String(authRes?.user || '').trim();
    if (resolvedUserId || fallbackName) {
      db.setKv('self_identity', {
        userId: resolvedUserId,
        name: fallbackName,
        displayName: fallbackName,
        realName: '',
      });
    }

    await syncWorkspaceUsers(db, nextCfg).catch(() => {});
    if (resolvedUserId) {
      const userRec = db.getUser(resolvedUserId);
      if (userRec) {
        db.setKv('self_identity', {
          userId: resolvedUserId,
          name: userRec.name || fallbackName,
          displayName: userRec.display_name || userRec.name || fallbackName,
          realName: userRec.real_name || '',
        });
      }
    }
    db.reconcileAllCachedUserNames();

    const channels = await syncChannels(db, nextCfg).catch(() => []);
    if (channels.length > 0) {
      const currentActive = db.getActiveView();
      const stillExists = channels.some((c) => c.id === currentActive?.channelId);
      const targetId = stillExists ? currentActive.channelId : channels[0].id;
      db.setActiveView(targetId, null);
      await syncChannelHistory(db, nextCfg, targetId, {
        limit: 40,
        syncUpdatedThreads: false,
        retries: 0,
        timeoutMs: 8000,
      }).catch(() => {});
    }

    db.bumpSyncSeq();
    const identity = db.getKv('self_identity', null);
    return {
      userId: resolvedUserId,
      userName: identity?.displayName || identity?.name || fallbackName || resolvedUserId,
      teamName: resolvedTeam,
    };
  },
});

const CAPABILITIES_CATALOG = {
  tools: [
    { name: 'open_slack_sidebar', title: '打开/聚焦侧边栏', description: '在 Antigravity 右侧边栏或全屏页打开 Slack 面板。' },
    { name: 'slack_get_active_context', title: '读取当前侧边栏会话', description: '读取用户在侧边栏当前正在查看的频道或 Thread 消息。' },
    { name: 'slack_list_channels', title: '列出频道与私信', description: '列出或刷新公共频道、私密群组与 1:1 私信 DM。' },
    { name: 'slack_read_messages', title: '读取频道消息', description: '按频道 ID 或名称读取消息历史（支持实时刷新）。' },
    { name: 'slack_read_thread', title: '读取 Thread 回复', description: '读取指定消息的完整 Thread 讨论串。' },
    { name: 'slack_search_messages', title: '搜索 Slack 消息', description: '检索本地 SQLite 缓存或调用 Slack 全工作区搜索 API。' },
    { name: 'slack_send_message', title: '发送消息/回复', description: '以本人身份向指定频道或 Thread 发送消息（支持 @提及自动解析与引用消息）。' },
    { name: 'slack_delete_message', title: '撤回/删除消息', description: '撤回或删除本人发送的 Slack 消息（调用 chat.delete 并同步本地缓存）。' },
    { name: 'slack_sidecar_status', title: 'Sidecar 与唤醒状态', description: '查看后台同步引擎心跳、用户轮询状态、关注频道与唤醒日志。' },
    { name: 'slack_get_config', title: '查看配置与能力清单', description: '读取全部非敏感配置项、默认值说明、关注频道及掩码 Token 状态。' },
    { name: 'slack_update_config', title: '修改非敏感配置', description: '动态修改轮询间隔、Demo 开关及自动唤醒规则。' },
    { name: 'slack_set_watch_channel', title: '设置关注频道', description: '为指定频道添加或取消星标关注（Watched）。' },
  ],
  resources: [
    { uri: 'slack://active', mimeType: 'text/plain', description: '侧边栏当前激活会话的纯文本记录。' },
    { uri: 'slack://channel/{channelId}', mimeType: 'text/plain', description: '按频道 ID 获取会话纯文本记录。' },
    { uri: 'slack://config', mimeType: 'application/json', description: '非敏感配置、Schema 说明、关注频道与能力总览 JSON。' },
  ],
  sidecarFeatures: [
    '零配置 PKCE 浏览器一键登录（无需创建私有 App 或填写 Client ID / Secret）',
    '纯用户身份轮询同步（默认 3s 覆盖所有频道、私密群组与 1:1 DM）与 12h 令牌自动续期',
    'SQLite WAL 共享缓存（UI 与模型毫秒级并发读取）',
    '实时事件唤醒通知（支持当前侧边栏选中频道的 @我 / 私信 DM / 全消息 / 可选关键词匹配，含去重）',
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
      authNotice: null,
      lastEventAt: 0,
      lastError: '',
      updatedAt: 0,
    };
  }
  const stale = Date.now() - Number(hb.updatedAt || 0) > 20000;
  return {
    ...hb,
    running: !stale && hb.status !== 'stopped',
    stale,
  };
}

function resolveChannel(db, { channelId, channelName } = {}) {
  if (channelId) {
    return db.getChannel(channelId);
  }
  if (channelName) {
    return db.findChannelByName(channelName);
  }
  const active = db.getActiveView();
  if (active?.channelId) {
    return db.getChannel(active.channelId);
  }
  const all = db.listChannels();
  return all[0] || null;
}

function getSelfIdentity(db, cfg) {
  if (cfg.demoMode) {
    return { userId: 'UDEMO_SELF', name: 'you', displayName: 'You (Demo)', realName: '' };
  }
  const stored = db.getKv('self_identity', null);
  if (stored && (stored.userId || stored.name || stored.displayName)) {
    return stored;
  }
  const hb = db.getKv('sidecar_heartbeat', null);
  if (hb?.selfUserId) {
    const u = db.getUser(hb.selfUserId);
    return {
      userId: hb.selfUserId,
      name: u?.name || hb.selfName || '',
      displayName: u?.display_name || hb.selfName || '',
      realName: '',
    };
  }
  return null;
}

async function buildUiState(db, cfg, { limit = 50, paneId = null } = {}) {
  if (cfg.demoMode) {
    ensureDemoData(db);
  }

  let channels = db.listChannels();
  if (!cfg.demoMode && channels.length === 0 && cfg.userToken) {
    try {
      channels = await syncChannels(db, cfg);
    } catch (err) {
      process.stderr.write(`[slack-mcp] initial syncChannels error: ${err.message}\n`);
    }
  }

  let users = db.listUsers({ includeBots: true });
  if (!cfg.demoMode && users.length === 0 && cfg.userToken) {
    try {
      await syncWorkspaceUsers(db, cfg);
      lastWorkspaceUserSyncAt = Date.now();
      users = db.listUsers({ includeBots: true });
    } catch (err) {
      process.stderr.write(`[slack-mcp] initial syncUsers error: ${err.message}\n`);
    }
  }

  let activeView = db.getActiveView();
  if (!activeView?.channelId && channels.length > 0) {
    activeView = db.setActiveView(channels[0].id, null);
  }

  const activeChannel = activeView?.channelId ? db.getChannel(activeView.channelId) : null;
  if (paneId && activeChannel?.id) {
    db.touchPaneSession(paneId, activeChannel.id, activeView?.threadTs || null);
  }

  let messages = activeChannel ? db.listMessages(activeChannel.id, { limit }) : [];
  if (activeChannel && !cfg.demoMode && messages.length === 0 && cfg.userToken) {
    try {
      const synced = await syncChannelHistory(db, cfg, activeChannel.id, { limit });
      messages = synced.messages;
    } catch (err) {
      process.stderr.write(`[slack-mcp] initial history sync error: ${err.message}\n`);
    }
  }

  let threadMessages = [];
  if (activeChannel && activeView?.threadTs) {
    threadMessages = db.listThreadMessages(activeChannel.id, activeView.threadTs);
  }

  return {
    pluginVersion: getPluginVersion(),
    channels,
    users,
    activeView,
    activeChannel,
    messages,
    threadMessages,
    latestChannelTs: activeChannel ? db.getLatestChannelTs(activeChannel.id) : '0',
    selfIdentity: getSelfIdentity(db, cfg),
    sidecar: getSidecarHealth(db),
    oauthStatus: oauthManager.getStatus(),
    authNotice: db.getKv('auth_notice', null),
    config: getSafeConfigSummary(cfg),
    configSchema: CONFIG_SCHEMA_DOCS,
    capabilities: CAPABILITIES_CATALOG,
    wakeupLogs: db.listWakeupLogs(15),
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
  'Messages starting with `[Slack]` and ending with `ref: channel=<channelId> [thread=<threadTs>] ts=<ts>` are Slack notifications forwarded by the Slack Sidebar plugin:',
  '1. When full channel or thread context is needed, call `slack_read_messages(channelId, refresh=true)` and, if `thread=` is present, `slack_read_thread(channelId, threadTs, refresh=true)`.',
  '2. The plugin never sends automatic replies to Slack. Decide whether, when, and what to reply based on the conversation context and user instructions, and confirm with the user before posting to shared channels when unsure.',
  '3. When replying to that Slack message, call `slack_send_message` with `channelId` and `threadTs` set to `thread=` if present, otherwise `ts=`.',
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
    description: 'Interactive Slack channels, DMs, and threads viewer for the Antigravity side panel.',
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

// 2. Slack Transcript Resources (for resource_link context attachments)
server.registerResource(
  'slack-active-transcript',
  'slack://active',
  {
    title: 'Active Slack Conversation',
    description: 'Plain-text transcript of the Slack channel or thread currently open in the side panel.',
    mimeType: 'text/plain',
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const active = db.getActiveView();
    const channel = active?.channelId ? db.getChannel(active.channelId) : db.listChannels()[0] || null;
    const messages = channel
      ? active?.threadTs
        ? db.listThreadMessages(channel.id, active.threadTs)
        : db.listMessages(channel.id, { limit: 40 })
      : [];
    return {
      contents: [
        {
          uri: 'slack://active',
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages, active?.threadTs),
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
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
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
      'Non-secret configuration values, schema metadata, watched channels, Sidecar status, and exposed capabilities catalog.',
    mimeType: 'application/json',
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const watchedChannels = db
      .listChannels()
      .filter((c) => c.watched)
      .map((c) => ({ id: c.id, name: c.name, kind: c.kind }));
    return {
      contents: [
        {
          uri: 'slack://config',
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              config: getConfigWithSchema(cfg),
              watchedChannels,
              sidecar: getSidecarHealth(db),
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
      'Open or focus the interactive Slack Sidebar UI in the Antigravity side panel. Optionally navigate directly to a specific channel or thread.',
    inputSchema: {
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
    if (cfg.demoMode) ensureDemoData(db);

    if (args.channelId) {
      db.setActiveView(args.channelId, args.threadTs || null);
      db.markChannelRead(args.channelId);
    }

    const state = await buildUiState(db, cfg, { limit: 40 });
    const summaryText = [
      `Slack Sidebar ready (${state.config.demoMode ? 'Demo Mode' : 'Live Mode'}).`,
      `Active view: ${state.activeChannel ? `${state.activeChannel.name} (${state.activeChannel.id})` : 'none'}.`,
      `Channels cached: ${state.channels.length}. Sidecar running: ${state.sidecar.running}.`,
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
  'slack_list_channels',
  {
    title: 'List Slack Channels & DMs',
    description:
      'List cached Slack public channels, private channels, group DMs, and 1:1 DMs. Set refresh=true to sync fresh channels from Slack API.',
    inputSchema: {
      kind: z
        .enum(['all', 'public_channel', 'private_channel', 'im', 'mpim'])
        .optional()
        .describe('Filter by channel type.'),
      query: z.string().optional().describe('Case-insensitive substring filter on channel or DM name.'),
      refresh: z.boolean().optional().describe('Sync fresh channel list from Slack API before returning.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    if (args.refresh && !cfg.demoMode) {
      await syncWorkspaceUsers(db, cfg).catch(() => {});
      db.reconcileAllCachedUserNames();
      await syncChannels(db, cfg);
    }
    const channels = db.listChannels({ kind: args.kind || 'all', query: args.query || '' });
    const text =
      channels.length === 0
        ? 'No Slack channels found.'
        : channels
            .map(
              (c) =>
                `- ${c.name} (${c.id}) [${c.kind}] unread=${c.unread_count}${c.watched ? ' [watched]' : ''}`
            )
            .join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { channels, demoMode: cfg.demoMode },
    };
  }
);

server.registerTool(
  'slack_get_active_context',
  {
    title: 'Get Active Sidebar Slack Conversation',
    description:
      'Read the Slack channel/DM and optional thread that the user currently has open in the Antigravity Slack side panel, including recent messages and Sidecar health.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
      refresh: z.boolean().optional().describe('Also fetch latest messages from Slack API right now.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const limit = args.limit ?? 30;
    const activeView = db.getActiveView();
    const channel = resolveChannel(db, { channelId: activeView?.channelId });

    if (!channel) {
      return {
        content: [{ type: 'text', text: 'No Slack channel is currently selected or cached.' }],
        structuredContent: { activeView, channel: null, messages: [], sidecar: getSidecarHealth(db) },
      };
    }

    if (args.refresh && !cfg.demoMode) {
      await syncChannelHistory(db, cfg, channel.id, { limit });
      if (activeView?.threadTs) {
        await syncThreadReplies(db, cfg, channel.id, activeView.threadTs);
      }
    }

    const messages = activeView?.threadTs
      ? db.listThreadMessages(channel.id, activeView.threadTs, { limit })
      : db.listMessages(channel.id, { limit });

    const sidecar = getSidecarHealth(db);
    const header = `Mode: ${cfg.demoMode ? 'Demo' : 'Live'} | Sidecar: ${sidecar.running ? 'running' : sidecar.status}`;
    const body = formatMessagesMarkdown(channel, messages, activeView?.threadTs);

    return {
      content: [{ type: 'text', text: `${header}\n${body}` }],
      structuredContent: { activeView, channel, messages, sidecar },
    };
  }
);

server.registerTool(
  'slack_read_messages',
  {
    title: 'Read Slack Channel Messages',
    description: 'Read messages from a specific Slack channel or DM by channelId or channelName.',
    inputSchema: {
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
    if (cfg.demoMode) ensureDemoData(db);
    const channel = resolveChannel(db, { channelId: args.channelId, channelName: args.channelName });
    if (!channel) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Channel not found. Call slack_list_channels to see available IDs.' }],
      };
    }

    const limit = args.limit ?? 40;
    if (args.refresh && !cfg.demoMode) {
      await syncChannelHistory(db, cfg, channel.id, { limit, oldest: args.sinceTs || null });
    }
    const messages = db.listMessages(channel.id, { limit, sinceTs: args.sinceTs || null });
    return {
      content: [{ type: 'text', text: formatMessagesMarkdown(channel, messages) }],
      structuredContent: { channel, messages },
    };
  }
);

server.registerTool(
  'slack_read_thread',
  {
    title: 'Read Slack Thread',
    description: 'Read all replies in a Slack thread.',
    inputSchema: {
      channelId: z.string().describe('Slack channel ID containing the thread.'),
      threadTs: z.string().describe('Parent message ts of the thread.'),
      refresh: z.boolean().optional().describe('Fetch fresh replies from Slack API before returning.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const channel = db.getChannel(args.channelId);
    if (args.refresh && !cfg.demoMode) {
      await syncWorkspaceUsers(db, cfg).catch(() => {});
      db.reconcileAllCachedUserNames();
    }
    let messages;
    if (args.refresh && !cfg.demoMode) {
      messages = await syncThreadReplies(db, cfg, args.channelId, args.threadTs);
    } else {
      messages = db.listThreadMessages(args.channelId, args.threadTs);
    }
    return {
      content: [{ type: 'text', text: formatMessagesMarkdown(channel, messages, args.threadTs) }],
      structuredContent: { channel, threadTs: args.threadTs, messages },
    };
  }
);

server.registerTool(
  'slack_search_messages',
  {
    title: 'Search Slack Messages',
    description:
      'Search Slack messages in the local real-time SQLite cache, or across the workspace via Slack search.messages API when User Token (xoxp-) is configured and useSlackApi=true.',
    inputSchema: {
      query: z.string().min(1).describe('Search query string.'),
      channelId: z.string().optional().describe('Optional channel ID filter for local search.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default 20).'),
      useSlackApi: z
        .boolean()
        .optional()
        .describe('Query Slack search.messages API directly (requires xoxp- User Token).'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const limit = args.limit ?? 20;

    if (args.useSlackApi) {
      const apiRes = await searchSlackApiMessages(db, cfg, args.query, { count: limit });
      const text =
        apiRes.results.length === 0
          ? `No Slack messages matched "${args.query}".`
          : apiRes.results
              .map(
                (r) =>
                  `- [#${r.channel_name || r.channel_id} | ${formatSlackTs(r.ts)}] ${r.user_name}: ${r.text}`
              )
              .join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: apiRes,
      };
    }

    const results = db.searchMessages(args.query, { channelId: args.channelId || null, limit });
    const text =
      results.length === 0
        ? `No cached messages matched "${args.query}".`
        : results
            .map(
              (r) =>
                `- [#${r.channel_name || r.channel_id} | ${formatSlackTs(r.ts)}] ${r.user_name}: ${r.text} (ts=${r.ts})`
            )
            .join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { usedSlackApi: false, results },
    };
  }
);

server.registerTool(
  'slack_send_message',
  {
    title: 'Send Slack Message',
    description:
      'Send a message or thread reply to a Slack channel or DM as the logged-in user (or Demo Mode when signed out). Plain @displayName / @username / @here / @channel mentions are automatically resolved into real Slack <@USER_ID> / <!here> / <!channel> mentions.',
    inputSchema: {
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
    let finalText = args.text;
    if (args.quoteTs) {
      const quotedMsg = db.getMessage(args.channelId, args.quoteTs);
      if (quotedMsg) {
        finalText = formatQuotedText(quotedMsg, args.text);
      }
    }
    const sent = await postMessage(db, cfg, {
      channelId: args.channelId,
      text: finalText,
      threadTs: args.threadTs || null,
    });
    return {
      content: [
        {
          type: 'text',
          text: `Sent message to ${args.channelId}${args.threadTs ? ` (thread ${args.threadTs})` : ''} at ts=${sent.ts}.`,
        },
      ],
      structuredContent: { message: sent },
    };
  }
);

server.registerTool(
  'slack_delete_message',
  {
    title: 'Recall / Delete Slack Message',
    description:
      'Recall (delete) a Slack message or thread reply sent by the user via chat.delete and synchronize the local SQLite cache.',
    inputSchema: {
      channelId: z.string().describe('Slack channel or DM ID.'),
      ts: z.string().describe('Timestamp (ts) of the message to recall/delete.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const result = await deleteMessage(db, cfg, {
      channelId: args.channelId,
      ts: args.ts,
    });
    return {
      content: [
        {
          type: 'text',
          text: `Recalled message ${args.ts} in ${args.channelId} (localDeleted=${result.deleted}).`,
        },
      ],
      structuredContent: result,
    };
  }
);

server.registerTool(
  'slack_sidecar_status',
  {
    title: 'Get Slack Sidecar Status & Wakeup Logs',
    description:
      'Inspect the Slack Realtime Sidecar heartbeat, pure-user polling state, watched channels, wakeup rule summary (without exposing tokens), and recent auto-wakeup logs.',
    inputSchema: {},
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const sidecar = getSidecarHealth(db);
    const safeConfig = getSafeConfigSummary(cfg);
    const watchedChannels = db
      .listChannels()
      .filter((c) => c.watched)
      .map((c) => ({ id: c.id, name: c.name, kind: c.kind }));
    const wakeupLogs = db.listWakeupLogs(10);

    const text = [
      `Sidecar status: ${sidecar.status} (running=${sidecar.running}, mode=${safeConfig.demoMode ? 'demo' : 'live'})`,
      `User poller active: ${Boolean(sidecar.userPollerActive)} | Poll interval: ${safeConfig.pollIntervalSec}s`,
      `Tokens configured: user=${safeConfig.hasUserToken} (${safeConfig.userTokenMasked || 'none'}), refresh=${safeConfig.hasRefreshToken} (${safeConfig.refreshTokenMasked || 'none'})`,
      `Auto-wakeup enabled: ${safeConfig.wakeup.enabled} (mode=${safeConfig.wakeup.mode}, keywords=${safeConfig.wakeup.triggerKeywords.join(', ')})`,
      `Watched channels (${watchedChannels.length}): ${watchedChannels.map((c) => c.name).join(', ') || 'none'}`,
      `Recent wakeups (${wakeupLogs.length}): ${wakeupLogs.map((w) => `[${w.status}] ${w.channel_id} (${w.matched_rule})`).join('; ') || 'none'}`,
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: { sidecar, config: safeConfig, watchedChannels, wakeupLogs },
    };
  }
);

server.registerTool(
  'slack_get_config',
  {
    title: 'Get Slack Sidebar Config & Capabilities',
    description:
      'Inspect all non-secret Slack Sidebar configuration options, schema definitions, env var overrides, masked token status, watched channels, and full capabilities catalog.',
    inputSchema: {},
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const configWithSchema = getConfigWithSchema(cfg);
    const watchedChannels = db
      .listChannels()
      .filter((c) => c.watched)
      .map((c) => ({ id: c.id, name: c.name, kind: c.kind }));
    const sidecar = getSidecarHealth(db);
    const v = configWithSchema.values;

    const text = [
      `Config file: ${configWithSchema.configPath}`,
      `Mode: ${v.demoMode ? 'Demo' : 'Live'} | Poll interval: ${v.pollIntervalSec}s`,
      `Tokens (masked): user=${v.userTokenMasked || 'none'}, refresh=${v.refreshTokenMasked || 'none'}`,
      `Wakeup: enabled=${v.wakeup.enabled}, mode=${v.wakeup.mode}, selfMention=${v.wakeup.triggerOnSelfMention}, dm=${v.wakeup.triggerOnDirectMessage}, allMessages=${v.wakeup.triggerOnAllMessages}, activeOnly=${v.wakeup.activeChannelOnly}, watchedOnly=${v.wakeup.watchedChannelsOnly}, cooldown=${v.wakeup.cooldownSec}s, keywords=[${v.wakeup.triggerKeywords.join(', ')}]`,
      `Watched channels (${watchedChannels.length}): ${watchedChannels.map((c) => `${c.name} (${c.id})`).join(', ') || 'none'}`,
      `Exposed model tools: ${CAPABILITIES_CATALOG.tools.map((t) => t.name).join(', ')}`,
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        ...configWithSchema,
        watchedChannels,
        sidecar,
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
      'Update non-secret Slack Sidebar configuration options (demoMode, pollIntervalSec, and auto-wakeup rules). Slack OAuth tokens remain protected and are managed only via one-click sign-in or the local 0600 config file.',
    inputSchema: {
      demoMode: z.boolean().optional().describe('Enable or disable Demo Mode.'),
      pollIntervalSec: z
        .number()
        .int()
        .min(3)
        .max(60)
        .optional()
        .describe('Pure-user polling interval in seconds (3-60).'),
      wakeup: z
        .object({
          enabled: z.boolean().optional().describe('Enable auto-wakeup on matched Slack messages.'),
          mode: z
            .enum(['active-pane', 'send-message', 'new-conversation'])
            .optional()
            .describe('Wakeup dispatch mode.'),
          targetConversationId: z
            .string()
            .optional()
            .describe('Target conversation ID when mode is send-message.'),
          triggerOnSelfMention: z
            .boolean()
            .optional()
            .describe('Wake when @me (your Slack user ID or username) is mentioned.'),
          triggerOnDirectMessage: z
            .boolean()
            .optional()
            .describe('Wake on incoming 1:1 Direct Messages (DMs) without needing @me.'),
          triggerOnAllMessages: z
            .boolean()
            .optional()
            .describe('Wake on any incoming non-self message in eligible channels.'),
          triggerKeywords: z
            .union([z.array(z.string()), z.string()])
            .optional()
            .describe('Comma-separated string or array of trigger keywords.'),
          watchedChannelsOnly: z
            .boolean()
            .optional()
            .describe('Only trigger auto-wakeup in starred/watched channels.'),
          activeChannelOnly: z
            .boolean()
            .optional()
            .describe('Only trigger auto-wakeup when the right side panel currently selects that channel.'),
          cooldownSec: z
            .number()
            .int()
            .min(0)
            .max(3600)
            .optional()
            .describe('Per-channel cooldown in seconds (0-3600).'),
        })
        .optional()
        .describe('Auto-wakeup rule settings.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const prevCfg = loadConfig();

    const sanitizedPatch = {};
    if (typeof args.demoMode === 'boolean') sanitizedPatch.demoMode = args.demoMode;
    if (args.pollIntervalSec !== undefined) sanitizedPatch.pollIntervalSec = args.pollIntervalSec;
    if (args.wakeup && typeof args.wakeup === 'object') {
      const w = {};
      if (typeof args.wakeup.enabled === 'boolean') w.enabled = args.wakeup.enabled;
      if (args.wakeup.mode !== undefined) w.mode = args.wakeup.mode;
      if (typeof args.wakeup.targetConversationId === 'string') {
        w.targetConversationId = args.wakeup.targetConversationId;
      }
      if (typeof args.wakeup.triggerOnSelfMention === 'boolean') {
        w.triggerOnSelfMention = args.wakeup.triggerOnSelfMention;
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
      if (typeof args.wakeup.watchedChannelsOnly === 'boolean') {
        w.watchedChannelsOnly = args.wakeup.watchedChannelsOnly;
      }
      if (typeof args.wakeup.activeChannelOnly === 'boolean') {
        w.activeChannelOnly = args.wakeup.activeChannelOnly;
      }
      if (args.wakeup.cooldownSec !== undefined) w.cooldownSec = args.wakeup.cooldownSec;
      sanitizedPatch.wakeup = w;
    }

    const nextCfg = saveConfig(sanitizedPatch);

    if (nextCfg.demoMode) {
      ensureDemoData(db);
    } else if (prevCfg.demoMode && !nextCfg.demoMode) {
      db.deleteDemoData();
      if (nextCfg.userToken) {
        try {
          await syncChannels(db, nextCfg);
        } catch (err) {
          process.stderr.write(`[slack-mcp] mode switch syncChannels error: ${err.message}\n`);
        }
      }
    }

    const seq = db.bumpSyncSeq();
    const safe = getSafeConfigSummary(nextCfg);
    const sidecar = getSidecarHealth(db);

    const text = [
      `Updated Slack Sidebar config (seq=${seq}).`,
      `Mode: ${safe.demoMode ? 'Demo' : 'Live'} | Poll: ${safe.pollIntervalSec}s`,
      `Wakeup: enabled=${safe.wakeup.enabled}, mode=${safe.wakeup.mode}, selfMention=${safe.wakeup.triggerOnSelfMention}, dm=${safe.wakeup.triggerOnDirectMessage}, allMessages=${safe.wakeup.triggerOnAllMessages}, watchedOnly=${safe.wakeup.watchedChannelsOnly}, cooldown=${safe.wakeup.cooldownSec}s, keywords=[${safe.wakeup.triggerKeywords.join(', ')}]`,
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: { config: safe, sidecar, seq },
    };
  }
);

server.registerTool(
  'slack_set_watch_channel',
  {
    title: 'Watch or Unwatch a Slack Channel',
    description:
      'Toggle the starred/watched flag on a Slack channel or DM (used for pinning in the sidebar and filtering watchedChannelsOnly auto-wakeup in background modes).',
    inputSchema: {
      channelId: z.string().optional().describe('Slack channel or DM ID.'),
      channelName: z.string().optional().describe('Slack channel or DM name.'),
      watched: z.boolean().describe('Set true to watch/star, false to unwatch.'),
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);
    const channel = resolveChannel(db, {
      channelId: args.channelId,
      channelName: args.channelName,
    });
    if (!channel) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Channel not found. Call slack_list_channels to list IDs.' }],
      };
    }
    const updated = db.setChannelWatched(channel.id, args.watched);
    const watchedChannels = db
      .listChannels()
      .filter((c) => c.watched)
      .map((c) => ({ id: c.id, name: c.name, kind: c.kind }));
    return {
      content: [
        {
          type: 'text',
          text: `${updated.name} (${updated.id}) watched=${updated.watched}. Total watched: ${watchedChannels.length}.`,
        },
      ],
      structuredContent: { channel: updated, watchedChannels },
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
      refresh: z.boolean().optional(),
      paneId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    if (args.refresh && !cfg.demoMode) {
      try {
        await syncWorkspaceUsers(db, cfg);
        db.reconcileAllCachedUserNames();
        await syncChannels(db, cfg);
      } catch (err) {
        process.stderr.write(`[slack-mcp] bootstrap sync error: ${err.message}\n`);
      }
    }
    const state = await buildUiState(db, cfg, { limit: 60, paneId: args.paneId || null });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_select_view',
  {
    title: 'App Select Channel/Thread',
    description: 'Internal UI handler to switch active channel or thread.',
    inputSchema: {
      channelId: z.string(),
      threadTs: z.string().nullable().optional(),
      refresh: z.boolean().optional(),
      paneId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    if (cfg.demoMode) ensureDemoData(db);

    const threadTs = args.threadTs || null;
    const activeView = db.setActiveView(args.channelId, threadTs);
    if (args.paneId) {
      db.touchPaneSession(args.paneId, args.channelId, threadTs);
    }
    db.markChannelRead(args.channelId);

    let messages;
    let threadMessages = [];
    let syncWarning = '';

    if (threadTs) {
      messages = db.listMessages(args.channelId, { limit: 60 });
      if (!cfg.demoMode && args.refresh) {
        try {
          threadMessages = await syncThreadReplies(db, cfg, args.channelId, threadTs, {
            retries: 0,
            timeoutMs: 8000,
          });
        } catch (err) {
          syncWarning = err.message;
          threadMessages = db.listThreadMessages(args.channelId, threadTs);
        }
      } else {
        threadMessages = db.listThreadMessages(args.channelId, threadTs);
      }
    } else {
      if (args.refresh && !cfg.demoMode && Date.now() - lastWorkspaceUserSyncAt > 5 * 60 * 1000) {
        await syncWorkspaceUsers(db, cfg).catch(() => {});
        db.reconcileAllCachedUserNames();
        lastWorkspaceUserSyncAt = Date.now();
      }
      if (!cfg.demoMode && (args.refresh || db.listMessages(args.channelId, { limit: 1 }).length === 0)) {
        try {
          const synced = await syncChannelHistory(db, cfg, args.channelId, {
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
        activeChannel: db.getChannel(args.channelId),
        channels: db.listChannels(),
        messages,
        threadMessages,
        latestChannelTs: db.getLatestChannelTs(args.channelId),
        selfIdentity: getSelfIdentity(db, cfg),
        seq: db.getSyncSeq(),
        ...(syncWarning ? { syncWarning } : {}),
      },
    };
  }
);

server.registerTool(
  'app_sync_thread',
  {
    title: 'App Sync Thread Replies',
    description: 'Internal UI handler to sync a single thread replies on demand without stalling view open.',
    inputSchema: {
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
    if (cfg.demoMode) {
      ensureDemoData(db);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          threadMessages: db.listThreadMessages(args.channelId, args.threadTs),
          synced: true,
          seq: db.getSyncSeq(),
        },
      };
    }

    try {
      const threadMessages = await syncThreadReplies(db, cfg, args.channelId, args.threadTs, {
        retries: 0,
        timeoutMs: 8000,
      });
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

function evaluatePendingPaneWakeups(db, cfg, { paneId, channelId, wakeupSinceTs }) {
  if (!cfg?.wakeup?.enabled || cfg.wakeup.mode !== 'active-pane') return [];
  if (!paneId || !channelId || !wakeupSinceTs) return [];

  const channel = db.getChannel(channelId);
  if (!channel) return [];

  const cooldownMs = Math.max(0, Number(cfg.wakeup.cooldownSec || 0)) * 1000;
  if (cooldownMs > 0) {
    const lastAt = db.getLastPaneWakeupAt(paneId, channelId);
    if (lastAt && Date.now() - lastAt < cooldownMs) {
      return [];
    }
  }

  const selfIdentity = getSelfIdentity(db, cfg);
  const recent = db.listMessagesAfter(channelId, wakeupSinceTs, { limit: 25 });
  const pending = [];

  for (const m of recent) {
    if (db.hasPaneWakeup(paneId, channelId, m.ts)) continue;
    const verdict = evaluateWakeupMatch(cfg, m, {
      channel,
      selfIdentity,
    });
    if (verdict.matched) {
      const replyThreadTs = String(m.thread_ts || m.ts);
      pending.push({
        channelId,
        ts: m.ts,
        threadTs: m.thread_ts || null,
        replyThreadTs,
        matchedRule: verdict.rule,
        prompt: buildWakeupPrompt(m, channel, verdict.rule),
      });
    }
  }

  return pending;
}

server.registerTool(
  'app_poll_updates',
  {
    title: 'App Poll Updates',
    description: 'Internal UI incremental poller checking SQLite sync sequence and per-pane active wakeups.',
    inputSchema: {
      lastSeq: z.number().optional(),
      channelId: z.string().optional(),
      threadTs: z.string().nullable().optional(),
      paneId: z.string().optional(),
      wakeupSinceTs: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const currentSeq = db.getSyncSeq();
    const sidecar = getSidecarHealth(db);
    const activeView = db.getActiveView();
    const targetChannelId = args.channelId || activeView?.channelId;
    const targetThreadTs = args.threadTs !== undefined ? args.threadTs : activeView?.threadTs;

    if (args.paneId && targetChannelId) {
      db.touchPaneSession(args.paneId, targetChannelId, targetThreadTs || null);
    }

    const latestChannelTs = targetChannelId ? db.getLatestChannelTs(targetChannelId) : '0';
    const pendingWakeups = evaluatePendingPaneWakeups(db, cfg, {
      paneId: args.paneId,
      channelId: targetChannelId,
      wakeupSinceTs: args.wakeupSinceTs,
    });

    const changed = args.lastSeq === undefined || Number(args.lastSeq) !== currentSeq;
    const pluginVersion = getPluginVersion();
    const authNotice = db.getKv('auth_notice', null);
    if (!changed) {
      return {
        content: [{ type: 'text', text: 'unchanged' }],
        structuredContent: {
          changed: false,
          pluginVersion,
          seq: currentSeq,
          sidecar,
          authNotice,
          latestChannelTs,
          pendingWakeups,
        },
      };
    }

    if (targetChannelId && activeView?.channelId === targetChannelId) {
      const ch = db.getChannel(targetChannelId);
      if (ch && ch.unread_count > 0) {
        db.markChannelRead(targetChannelId);
      }
    }

    return {
      content: [{ type: 'text', text: 'updated' }],
      structuredContent: {
        changed: true,
        pluginVersion,
        seq: db.getSyncSeq(),
        sidecar,
        authNotice,
        channels: db.listChannels(),
        users: db.listUsers({ includeBots: true }),
        activeChannel: targetChannelId ? db.getChannel(targetChannelId) : null,
        messages: targetChannelId ? db.listMessages(targetChannelId, { limit: 60 }) : [],
        threadMessages:
          targetChannelId && targetThreadTs
            ? db.listThreadMessages(targetChannelId, targetThreadTs)
            : [],
        latestChannelTs,
        selfIdentity: getSelfIdentity(db, cfg),
        pendingWakeups,
        wakeupLogs: db.listWakeupLogs(15),
        config: getSafeConfigSummary(cfg),
      },
    };
  }
);

server.registerTool(
  'app_claim_pane_wakeup',
  {
    title: 'App Claim Pane Wakeup',
    description: 'Internal UI atomic claim to deduplicate and enforce cooldown for per-pane active wakeup.',
    inputSchema: {
      paneId: z.string(),
      channelId: z.string(),
      ts: z.string(),
      matchedRule: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const cooldownMs = Math.max(0, Number(cfg?.wakeup?.cooldownSec || 0)) * 1000;
    if (cooldownMs > 0) {
      const lastAt = db.getLastPaneWakeupAt(args.paneId, args.channelId);
      if (lastAt && Date.now() - lastAt < cooldownMs) {
        return {
          content: [{ type: 'text', text: 'cooldown' }],
          structuredContent: { claimed: false, reason: 'cooldown_active' },
        };
      }
    }
    const claimed = db.tryClaimPaneWakeup({
      paneId: args.paneId,
      channelId: args.channelId,
      ts: args.ts,
      matchedRule: args.matchedRule,
    });
    return {
      content: [{ type: 'text', text: claimed ? 'claimed' : 'duplicate' }],
      structuredContent: { claimed },
    };
  }
);

server.registerTool(
  'app_finish_pane_wakeup',
  {
    title: 'App Finish Pane Wakeup',
    description: 'Internal UI handler recording sent or failed status for a pane wakeup.',
    inputSchema: {
      paneId: z.string(),
      channelId: z.string(),
      ts: z.string(),
      status: z.enum(['sent', 'failed']),
      detail: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    db.updatePaneWakeupStatus(args.paneId, args.channelId, args.ts, args.status, args.detail || '');
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        ok: true,
        wakeupLogs: db.listWakeupLogs(15),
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
    const result = await deleteMessage(db, cfg, {
      channelId: args.channelId,
      ts: args.ts,
    });
    const closedThread = Boolean(args.threadTs && args.threadTs === args.ts);
    if (closedThread) {
      db.setActiveView(args.channelId, null);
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
        channels: db.listChannels(),
        ...(closedThread ? { activeView: { channelId: args.channelId, threadTs: null } } : {}),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_send_message',
  {
    title: 'App Send Message',
    description: 'Internal UI action to send a message or thread reply.',
    inputSchema: {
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
    const sent = await postMessage(db, cfg, {
      channelId: args.channelId,
      text: args.text,
      threadTs: args.threadTs || null,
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
  'app_save_settings',
  {
    title: 'App Save Settings',
    description: 'Internal UI action to save non-secret sync and wakeup settings.',
    inputSchema: {
      demoMode: z.boolean().optional(),
      pollIntervalSec: z.number().optional(),
      wakeup: z
        .object({
          enabled: z.boolean().optional(),
          mode: z.enum(['active-pane', 'send-message', 'new-conversation']).optional(),
          targetConversationId: z.string().optional(),
          triggerOnSelfMention: z.boolean().optional(),
          triggerOnDirectMessage: z.boolean().optional(),
          triggerOnAllMessages: z.boolean().optional(),
          triggerKeywords: z.union([z.array(z.string()), z.string()]).optional(),
          watchedChannelsOnly: z.boolean().optional(),
          activeChannelOnly: z.boolean().optional(),
          cooldownSec: z.number().optional(),
        })
        .optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const patch = {};
    if (typeof args.demoMode === 'boolean') patch.demoMode = args.demoMode;
    if (args.pollIntervalSec !== undefined) patch.pollIntervalSec = args.pollIntervalSec;
    if (args.wakeup && typeof args.wakeup === 'object') patch.wakeup = args.wakeup;

    const nextCfg = saveConfig(patch);
    let syncError = '';

    if (nextCfg.demoMode) {
      ensureDemoData(db);
    } else {
      db.deleteDemoData();
      if (nextCfg.userToken) {
        try {
          const channels = await syncChannels(db, nextCfg);
          if (channels.length > 0) {
            const currentActive = db.getActiveView();
            const stillExists = channels.some((c) => c.id === currentActive?.channelId);
            const targetId = stillExists ? currentActive.channelId : channels[0].id;
            db.setActiveView(targetId, null);
            await syncChannelHistory(db, nextCfg, targetId, { limit: 40 });
          }
        } catch (err) {
          syncError = err.message;
        }
      }
    }

    db.bumpSyncSeq();
    const state = await buildUiState(db, nextCfg, { limit: 60 });
    return {
      content: [{ type: 'text', text: syncError ? `Saved with sync warning: ${syncError}` : 'Settings saved' }],
      structuredContent: {
        ...state,
        syncError,
      },
    };
  }
);

server.registerTool(
  'app_toggle_watch_channel',
  {
    title: 'App Toggle Watch Channel',
    description: 'Internal UI action to pin/watch a channel.',
    inputSchema: {
      channelId: z.string(),
      watched: z.boolean(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const updated = db.setChannelWatched(args.channelId, args.watched);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        channel: updated,
        channels: db.listChannels(),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_clear_wakeup_logs',
  {
    title: 'App Clear Wakeup Logs',
    description: 'Internal UI action to clear wakeup_log and pane_wakeup_log history.',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const db = getDb();
    const result = db.clearWakeupLogs();
    return {
      content: [{ type: 'text', text: 'Wakeup logs cleared' }],
      structuredContent: {
        ...result,
        wakeupLogs: [],
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_start_oauth',
  {
    title: 'App Start Slack PKCE One-Click Login',
    description: 'Internal UI action to start local loopback PKCE OAuth 2.0 listener and build Slack authorize URL using the built-in public client ID.',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const db = getDb();
    const oauthStatus = await oauthManager.start();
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
);

server.registerTool(
  'app_get_oauth_status',
  {
    title: 'App Poll OAuth Login Status',
    description: 'Internal UI poller checking whether browser OAuth callback has succeeded.',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const db = getDb();
    const oauthStatus = oauthManager.getStatus();
    if (oauthStatus.status === 'succeeded') {
      const state = await buildUiState(db, loadConfig(), { limit: 60 });
      return {
        content: [{ type: 'text', text: 'succeeded' }],
        structuredContent: {
          ...state,
          oauthStatus,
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
  'app_sign_out',
  {
    title: 'App Sign Out Slack User',
    description: 'Internal UI action to sign out Slack user tokens and return to Demo Mode.',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async () => {
    const db = getDb();
    oauthManager.cancel();
    const nextCfg = saveConfig({
      clearUserToken: true,
      demoMode: true,
      teamName: '',
    });
    db.setKv('self_identity', null);
    db.setKv('auth_notice', null);
    ensureDemoData(db);
    db.bumpSyncSeq();
    const state = await buildUiState(db, nextCfg, { limit: 60 });
    return {
      content: [{ type: 'text', text: 'Signed out' }],
      structuredContent: state,
    };
  }
);

server.registerTool(
  'app_simulate_demo_message',
  {
    title: 'App Simulate Demo Message',
    description: 'Internal UI action to simulate a real-time incoming Slack message in Demo Mode.',
    inputSchema: {
      channelId: z.string().optional(),
      text: z.string().optional(),
      senderName: z.string().optional(),
      triggerWakeup: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    ensureDemoData(db);

    const active = db.getActiveView();
    const channelId = args.channelId || active?.channelId || 'DEMO_ENG_INCIDENTS';
    const isWakeupDemo = Boolean(args.triggerWakeup);
    const defaultText = isWakeupDemo
      ? '@you 生产环境华东区网关持续返回 504，请帮忙立即排查代码里的重试与超时配置！'
      : `实时模拟消息 (${new Date().toLocaleTimeString('en-US', { hour12: false })}): 订单对账批处理刚刚完成，发现 2 笔异常流水待确认。`;

    const msg = injectDemoMessage(db, {
      channelId,
      text: args.text || defaultText,
      senderName: args.senderName || 'Alex Chen',
      senderId: 'UDEMO_ALEX',
      markUnread: active?.channelId !== channelId,
    });

    if (isWakeupDemo) {
      db.setKv('demo_pending_wakeup', {
        ts: msg.ts,
        msg,
        consumed: false,
      });
    }

    return {
      content: [{ type: 'text', text: `Injected demo message ${msg.ts}` }],
      structuredContent: {
        injected: msg,
        channels: db.listChannels(),
        messages: db.listMessages(channelId, { limit: 60 }),
        config: getSafeConfigSummary(cfg),
        seq: db.getSyncSeq(),
      },
    };
  }
);

server.registerTool(
  'app_search_messages',
  {
    title: 'App Search Slack Messages',
    description: 'Internal UI action to search cached messages or live Slack workspace search.',
    inputSchema: {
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
    if (cfg.demoMode) ensureDemoData(db);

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

    if (args.useSlackApi && !cfg.demoMode && cfg.userToken) {
      let apiQuery = cleanQuery;
      if (args.channelId) {
        const ch = db.getChannel(args.channelId);
        if (ch && (ch.kind === 'public_channel' || ch.kind === 'private_channel') && ch.name) {
          const cleanName = String(ch.name).replace(/^#/, '').trim();
          if (cleanName) apiQuery = `in:${cleanName} ${cleanQuery}`;
        }
      }
      try {
        const apiRes = await searchSlackApiMessages(db, cfg, apiQuery, {
          count: Math.min(50, limit),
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
        const fallback = db.searchMessages(cleanQuery, {
          channelId: args.channelId || null,
          limit,
        });
        return {
          content: [{ type: 'text', text: `fallback:${fallback.length}` }],
          structuredContent: {
            query: cleanQuery,
            channelId: args.channelId || null,
            usedSlackApi: false,
            apiError: err instanceof Error ? err.message : String(err),
            results: fallback,
          },
        };
      }
    }

    const results = db.searchMessages(cleanQuery, {
      channelId: args.channelId || null,
      limit,
    });
    return {
      content: [{ type: 'text', text: `cached:${results.length}` }],
      structuredContent: {
        query: cleanQuery,
        channelId: args.channelId || null,
        usedSlackApi: false,
        results,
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
