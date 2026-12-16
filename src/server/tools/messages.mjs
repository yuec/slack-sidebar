// Messages: reading, searching, threads, sending and deleting.
import { z } from 'zod';
import { howToGrant } from '../../shared/bot-scopes.mjs';
import { loadConfig } from '../../shared/config.mjs';
import { getJoinedChannel, listJoinedChannels } from '../../shared/conversations.mjs';
import { getDb } from '../../shared/db.mjs';
import {
  decodePanelFiles,
  MAX_OUTGOING_BYTES,
  MAX_OUTGOING_FILES,
  readOutgoingFiles,
} from '../../shared/outgoing-files.mjs';
import {
  deleteMessageAsIdentity,
  formatQuotedText,
  postMessageAsIdentity,
  searchMessagesAsIdentity,
  syncIdentityChannelHistory,
  syncIdentityThreadReplies,
  syncIdentityWorkspaceUsers,
} from '../../shared/slack-api.mjs';
import { LEASE_TTL_MS } from '../context.mjs';
import { READ_ONLY_TOOL, registerTool } from '../register-tool.mjs';
import {
  formatMessagesMarkdown,
  formatSlackTs,
  getSidecarHealth,
  resolveIdentityChannel,
  resolveModelIdentity,
} from '../state.mjs';

// Sending files needs a permission that an identity authorized earlier lacks.
function lacksFileScope(files, err) {
  return files.length > 0 && ['missing_scope', 'not_allowed_token_type'].includes(err?.slackError || '');
}

registerTool(
  'slack_get_active_context',
  {
    title: 'Get Active Sidebar Slack Conversation',
    annotations: READ_ONLY_TOOL,
    description:
      'Read the Slack channel/DM and optional thread currently active for the given identity, including recent messages and Sidecar health.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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
    const channel = resolveIdentityChannel(db, ident);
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

registerTool(
  'slack_read_messages',
  {
    title: 'Read Slack Channel Messages',
    annotations: READ_ONLY_TOOL,
    description: 'Read messages from a Slack channel or DM joined by the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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
    const channel = resolveIdentityChannel(db, ident, {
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

registerTool(
  'slack_read_thread',
  {
    title: 'Read Slack Thread',
    annotations: READ_ONLY_TOOL,
    description: 'Read all replies in a Slack thread within a channel joined by the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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
    const channel = getJoinedChannel(db, ident, args.channelId);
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

registerTool(
  'slack_search_messages',
  {
    title: 'Search Slack Messages',
    annotations: READ_ONLY_TOOL,
    description:
      'Search Slack messages within channels joined by the specified identity (or via Slack search.messages API when kind=user and useSlackApi=true).',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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

registerTool(
  'slack_send_message',
  {
    title: 'Send Slack Message',
    description:
      `Send a message or thread reply as the specified Slack identity (Bot or human user), with text, local files or both. Plain @name/@alias/@here/@channel mentions automatically resolve to real Slack mentions. Everyone in the channel can open an attached file, so attach only files the user asked to send. At most ${MAX_OUTGOING_FILES} files, ${MAX_OUTGOING_BYTES / 1024 / 1024} MB together. Files that hold credentials are refused.`,
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
      channelId: z.string().describe('Target Slack channel or DM ID.'),
      text: z.string().optional().describe('Message text to send. Optional when files are attached.'),
      filePaths: z
        .array(z.string())
        .max(MAX_OUTGOING_FILES)
        .optional()
        .describe('Absolute paths of local files to attach to the message.'),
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

    const files = readOutgoingFiles(args.filePaths);
    let finalText = args.text || '';
    if (args.quoteTs) {
      const quotedMsg = db.getMessage(args.channelId, args.quoteTs);
      if (quotedMsg) {
        finalText = formatQuotedText(quotedMsg, finalText);
      }
    }

    let sent;
    try {
      sent = await postMessageAsIdentity(db, cfg, ident, {
        channelId: args.channelId,
        text: finalText,
        threadTs: args.threadTs || null,
        files,
        source: 'agent_sent',
      });
    } catch (err) {
      if (!lacksFileScope(files, err)) throw err;
      const text = `身份「${ident.name}」还没有 files:write 权限，附件和文字都没有发出。${howToGrant(ident)}`;
      return { isError: true, content: [{ type: 'text', text }] };
    }

    const where = `${args.channelId}${args.threadTs ? ` (thread ${args.threadTs})` : ''}`;
    const attached = files.length > 0 ? ` with ${files.map((f) => f.name).join(', ')}` : '';
    return {
      content: [
        {
          type: 'text',
          text: sent
            ? `Sent message as ${ident.id} (@${ident.name}) to ${where}${attached} at ts=${sent.ts}.`
            : `Slack accepted the message as ${ident.id} (@${ident.name}) to ${where}${attached} and is still processing the files. It will appear shortly. Do not send it again.`,
        },
      ],
      // Claude Code shows the model structuredContent in place of the text, so a
      // message still on its way carries none: the text says not to send it again.
      ...(sent ? { structuredContent: { identityId: ident.id, message: sent } } : {}),
    };
  }
);

registerTool(
  'slack_delete_message',
  {
    title: 'Recall / Delete Slack Message',
    description:
      'Recall (delete) a Slack message or thread reply sent by the specified identity via chat.delete and synchronize the local SQLite cache.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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
          text:
            `Recalled message ${args.ts} in ${args.channelId} as ${ident.id} (localDeleted=${result.deleted}).` +
            (result.filesKept.length > 0 ? ` Still stored in Slack: ${result.filesKept.join(', ')}.` : ''),
        },
      ],
      structuredContent: { identityId: ident.id, ...result },
    };
  }
);

registerTool(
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

registerTool(
  'app_send_message',
  {
    title: 'App Send Message',
    description: 'Internal UI action to send a message or thread reply as the bound identity.',
    inputSchema: {
      paneId: z.string().optional(),
      identityId: z.string(),
      channelId: z.string(),
      text: z.string(),
      threadTs: z.string().nullable().optional(),
      // Files the person picked: their bytes in base64.
      files: z
        .array(z.object({ name: z.string(), data: z.string() }))
        .max(MAX_OUTGOING_FILES)
        .optional(),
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

    const files = decodePanelFiles(args.files);
    let sent;
    try {
      sent = await postMessageAsIdentity(db, cfg, ident, {
        channelId: args.channelId,
        text: args.text,
        threadTs: args.threadTs || null,
        files,
        source: 'ui_sent',
      });
    } catch (err) {
      if (!lacksFileScope(files, err)) throw err;
      return { content: [{ type: 'text', text: 'missing_scope' }], structuredContent: { missingScope: true } };
    }
    return {
      content: [{ type: 'text', text: sent ? `sent:${sent.ts}` : 'sent: pending' }],
      structuredContent: {
        sent,
        messages: db.listMessages(args.channelId, { limit: 60 }),
        threadMessages: args.threadTs ? db.listThreadMessages(args.channelId, args.threadTs) : [],
        seq: db.getSyncSeq(),
      },
    };
  }
);

registerTool(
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
        filesKept: result.filesKept,
        messages: db.listMessages(args.channelId, { limit: 60 }),
        threadMessages:
          args.threadTs && args.threadTs !== args.ts
            ? db.listThreadMessages(args.channelId, args.threadTs)
            : [],
        channels: listJoinedChannels(db, ident),
        ...(closedThread ? { activeView: { channelId: args.channelId, threadTs: null } } : {}),
        seq: db.getSyncSeq(),
      },
    };
  }
);

registerTool(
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
        usedSlackApi: false,
        results: res.results,
      },
    };
  }
);
