// Channels: listing, joining, leaving, mute and watch.
import { z } from 'zod';
import { getIdentityById, loadConfig } from '../../shared/config.mjs';
import { listJoinedChannels } from '../../shared/conversations.mjs';
import { getDb } from '../../shared/db.mjs';
import {
  joinPublicChannelAsIdentity,
  leaveChannelAsIdentity,
  listPublicChannelsForIdentity,
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityWorkspaceUsers,
} from '../../shared/slack-api.mjs';
import { LEASE_TTL_MS } from '../context.mjs';
import { READ_ONLY_TOOL, registerTool } from '../register-tool.mjs';
import { buildUiState, resolveIdentityChannel, resolveModelIdentity } from '../state.mjs';

registerTool(
  'slack_list_channels',
  {
    title: 'List Joined Slack Channels & DMs',
    annotations: READ_ONLY_TOOL,
    description:
      'List joined public and private channels. Only human accounts also support 1:1 and group DMs. Set refresh=true to re-sync users.conversations from Slack.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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
    const channels = listJoinedChannels(db, ident, {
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

registerTool(
  'slack_set_channel_mute',
  {
    title: 'Mute or Unmute a Joined Channel',
    description: 'Mute or unmute automatic wakeup notifications on a joined channel for the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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

registerTool(
  'slack_set_watch_channel',
  {
    title: 'Watch or Unwatch a Slack Channel',
    description:
      'Toggle the starred/watched flag on a joined Slack channel or DM for the specified identity.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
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
            text: `Channel not found in identity ${ident.id} joined channels.`,
          },
        ],
      };
    }

    const updated = db.setIdentityChannelWatched(ident.id, channel.id, args.watched);
    const watchedChannels = listJoinedChannels(db, ident)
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

registerTool(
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

registerTool(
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

registerTool(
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

registerTool(
  'app_leave_channel',
  {
    title: 'App Leave Channel',
    description:
      'Leave a joined Slack channel via conversations.leave (returns missingScope when a Bot lacks channels:manage or groups:write).',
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
    const identity = getIdentityById(loadConfig(), args.identityId);
    if (!identity) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }],
      };
    }

    try {
      const res = await leaveChannelAsIdentity(db, identity, args.channelId);
      if (!res.ok) {
        return {
          content: [{ type: 'text', text: res.error || 'error' }],
          structuredContent: {
            left: false,
            missingScope: Boolean(res.missingScope),
            apiError: res.message || '退出频道失败',
          },
        };
      }
      const state = await buildUiState(db, loadConfig(), {
        paneId: args.paneId || null,
        identityId: identity.id,
        limit: 60,
      });
      return {
        content: [{ type: 'text', text: `left:${args.channelId}` }],
        structuredContent: { ...state, left: true },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: 'error' }],
        structuredContent: {
          left: false,
          apiError: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
);

registerTool(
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
        channels: listJoinedChannels(db, getIdentityById(loadConfig(), args.identityId)),
        seq: db.getSyncSeq(),
      },
    };
  }
);

registerTool(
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
        channels: listJoinedChannels(db, getIdentityById(loadConfig(), args.identityId)),
        seq: db.getSyncSeq(),
      },
    };
  }
);
