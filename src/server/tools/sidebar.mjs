// Opening the panel, its bootstrap, view selection, polling and links.
import { z } from 'zod';
import { buildHostUiToolMeta } from '../../hosts/index.mjs';
import {
  getIdentityById,
  getSafeAppFactorySummary,
  getSafeConfigSummary,
  loadConfig,
} from '../../shared/config.mjs';
import { getJoinedChannel, listJoinedChannels } from '../../shared/conversations.mjs';
import { getDb } from '../../shared/db.mjs';
import { getAgentApiResolution } from '../../shared/paths.mjs';
import {
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityThreadReplies,
  syncIdentityWorkspaceUsers,
} from '../../shared/slack-api.mjs';
import { openInSystemBrowser } from '../../shared/system-browser.mjs';
import {
  ACTIVE_HOST,
  APP_URI,
  HOST,
  lastWorkspaceUserSyncByIdentity,
  LEASE_TTL_MS,
  oauthManager,
  pluginVersion,
} from '../context.mjs';
import { registerTool } from '../register-tool.mjs';
import {
  buildRuntimeIdentities,
  buildUiState,
  formatMessagesMarkdown,
  getSidecarHealth,
  listDeliverablePaneWakeups,
  resolveModelIdentity,
  toSelfIdentity,
} from '../state.mjs';
import { belongsToThread, currentThread, threadIdentity } from '../thread-context.mjs';

registerTool(
  'open_slack_sidebar',
  {
    title: 'Slack',
    description:
      'Open Slack Sidebar. Omit arguments to restore the current chat’s Slack identity and channel or show the identity picker.',
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe('Optional conversation ID for hosts without automatic session context.'),
      identityId: z.string().optional().describe('Optional Slack identity ID to bind/focus.'),
      channelId: z.string().optional().describe('Optional Slack channel/DM ID to focus.'),
      threadTs: z.string().optional().describe('Optional thread parent timestamp to open.'),
    },
    _meta: buildHostUiToolMeta(ACTIVE_HOST, APP_URI, 'Slack'),
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();

    let targetIdentityId = currentThread()
      ? threadIdentity(cfg)?.id || null
      : args.identityId ? String(args.identityId).trim().toLowerCase() : null;
    if (!currentThread() && !targetIdentityId && args.conversationId) {
      const matched = (cfg.identities || []).find(
        (i) => i.target.sessionId === String(args.conversationId).trim()
      );
      if (matched) targetIdentityId = matched.id;
    }

    // A session read from the environment is fixed at start; /clear can leave it behind.
    if (HOST.session.from === 'env' && currentThread() && args.conversationId &&
        args.conversationId.trim() !== currentThread()) {
      return { isError: true, content: [{ type: 'text', text: 'Claude 会话已变更，请重新连接插件后再打开侧栏。' }] };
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

if (HOST.opensSystemBrowser) {
  registerTool(
    'app_open_external_url',
    {
      title: 'Open in system browser',
      description: 'Open a user-selected web link from the local Slack sidebar in the default browser.',
      inputSchema: { url: z.string().min(1).max(32768) },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ url }) => {
      const opened = await openInSystemBrowser(url);
      return {
        isError: !opened,
        content: [{ type: 'text', text: opened ? 'opened' : '无法使用系统浏览器打开链接' }],
      };
    }
  );
}

registerTool(
  'app_get_bootstrap',
  {
    title: 'App Bootstrap',
    description: 'Internal UI bootstrap state for Slack Sidebar.',
    inputSchema: {
      paneId: z.string().optional(),
      refresh: z.boolean().optional(),
      displayMode: z.enum(['inline', 'fullscreen', 'pip']).optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const paneId = args.paneId ? String(args.paneId).trim() : '';
    if (paneId) {
      db.setKv('panel_diagnostics', {
        version: pluginVersion, pid: process.pid, displayMode: args.displayMode ?? 'unknown',
        scope: currentThread() ? 'thread' : 'pane',
      });
    }

    // A thread's own binding first; without a thread, the identity this pane leases.
    let targetIdentityId = currentThread() ? threadIdentity(cfg)?.id || null : null;
    if (!currentThread() && paneId) {
      const existingLease = db.findIdentityLeaseByPane(paneId, { ttlMs: LEASE_TTL_MS });
      if (existingLease) targetIdentityId = existingLease.identity_id;
    }

    if (targetIdentityId) {
      const ident = getIdentityById(cfg, targetIdentityId);
      if (!ident) {
        targetIdentityId = null;
      } else if (paneId) {
        // Reopening the same thread can replace an iframe before its lease expires.
        const claim = db.claimIdentityLease(ident.id, paneId, {
          force: belongsToThread(ident),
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

registerTool(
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
        activeChannel: getJoinedChannel(db, ident, args.channelId),
        channels: listJoinedChannels(db, ident),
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

registerTool(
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
    if (!boundIdentity || (currentThread() && !belongsToThread(boundIdentity))) {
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

    const requestedChannelId = args.channelId || db.getLastIdentityView(boundIdentity.id)?.channelId;
    const resetView = boundIdentity.kind === 'bot' && requestedChannelId &&
      !getJoinedChannel(db, boundIdentity, requestedChannelId);
    const touch = db.touchIdentityLease(boundIdentity.id, args.paneId, {
      activeChannelId: resetView ? null : args.channelId,
      activeThreadTs: resetView ? null : args.threadTs,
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
    const changed = resetView || args.lastSeq === undefined || Number(args.lastSeq) !== currentSeq;

    if (!changed) {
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
          latestChannelTs: requestedChannelId ? db.getLatestAnyChannelTs(requestedChannelId) : '0',
          pendingWakeups,
        },
      };
    }

    if (!resetView && requestedChannelId) {
      db.markIdentityChannelRead(boundIdentity.id, requestedChannelId);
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
