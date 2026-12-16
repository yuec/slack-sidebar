// Listing identities and binding them to panels and conversations.
import { z } from 'zod';
import {
  buildHandshakePrompt,
  getHostAdapter,
  listHostAdapterIds,
  listHostAdapters,
  threadAdapterOf,
} from '../../hosts/index.mjs';
import {
  getIdentityById,
  getSafeIdentitySummary,
  loadConfig,
  removeIdentityConfig,
  upsertIdentityConfig,
} from '../../shared/config.mjs';
import { listJoinedChannels } from '../../shared/conversations.mjs';
import { getDb } from '../../shared/db.mjs';
import { syncIdentityChannels } from '../../shared/slack-api.mjs';
import { HOST, LEASE_TTL_MS, oauthManager, saveBoundIdentity, threadTarget } from '../context.mjs';
import { READ_ONLY_TOOL, registerTool } from '../register-tool.mjs';
import { buildRuntimeIdentities, buildUiState } from '../state.mjs';
import { belongsToThread, currentThread, threadIdentity } from '../thread-context.mjs';

registerTool(
  'slack_list_identities',
  {
    title: 'List Slack Identities',
    annotations: READ_ONLY_TOOL,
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
                `- ${i.id} [${i.kind}] @${i.name} (${i.teamName || i.teamId || 'no-team'}) target=${i.target?.adapter || 'none'}${i.target?.cwd ? `@${i.target.cwd}` : ''} channels=${i.channelCount} lease=${i.lease?.active ? i.lease.pane_id : 'idle'} boundConv=${i.target.sessionId || 'none'} pending=${i.pendingInboxCount}`
            )
            .join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { identities },
    };
  }
);

registerTool(
  'slack_bind_conversation',
  {
    title: 'Bind Slack Identity to Client Conversation',
    description:
      `Register this client conversation/session ID (e.g. ${listHostAdapters().flatMap((a) => a.sessionEnvVars).join(', ')}) on a Slack identity so offline background wakeups route to this conversation.`,
    inputSchema: {
      identityId: z.string().describe('Slack identity ID (e.g. bot-pm).'),
      conversationId: z.string().min(1).describe('Host conversation/session/thread ID to bind.'),
      adapter: (() => {
        const ids = listHostAdapterIds();
        return ids.length > 0
          ? z.enum(ids).optional().describe(`Optional host adapter ID (${ids.join(', ')}).`)
          : z.string().optional().describe('Optional host adapter ID.');
      })(),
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

    let requestedAdapter = '';
    if (args.adapter !== undefined) {
      const adapterObj = getHostAdapter(args.adapter);
      if (!adapterObj) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Unknown host adapter "${args.adapter}". Valid adapters: ${listHostAdapterIds().join(', ')}.`,
            },
          ],
        };
      }
      requestedAdapter = adapterObj.id;
    }

    const cleanConvId = String(args.conversationId).trim();
    if (currentThread()) {
      if (currentThread() !== cleanConvId || (requestedAdapter && requestedAdapter !== threadAdapterOf(HOST)) ||
          (target.target.sessionId && !belongsToThread(target))) {
        return { isError: true, content: [{ type: 'text', text: '会话不匹配，请在目标对话中确认绑定或接管。' }] };
      }
    }
    const { identity } = currentThread()
      ? saveBoundIdentity({ id: target.id }, cleanConvId)
      : upsertIdentityConfig(
          {
            id: target.id,
            target: {
              ...(requestedAdapter ? { adapter: requestedAdapter } : {}),
              sessionId: cleanConvId,
            },
          },
          { exclusiveConversationBinding: true }
        );
    const seq = db.bumpSyncSeq();
    const safe = getSafeIdentitySummary(identity);
    const activeAdapter = safe.target.adapter;
    return {
      content: [
        {
          type: 'text',
          text: `Bound identity ${safe.id} (@${safe.name}) to ${activeAdapter} session ${cleanConvId}.`,
        },
      ],
      structuredContent: {
        identity: safe,
        adapter: activeAdapter,
        sessionId: cleanConvId,
        seq,
      },
    };
  }
);

registerTool(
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

    const thread = currentThread();
    const elsewhere = thread && identity.target.sessionId && !belongsToThread(identity);
    const claim = elsewhere && !args.force
      ? { ok: false, holder: { sessionId: identity.target.sessionId } }
      : db.claimIdentityLease(identity.id, args.paneId, {
          force: Boolean(args.force) || belongsToThread(identity),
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

    if (thread) {
      saveBoundIdentity({ id: identity.id }, thread, args.force);
      oauthManager.cancel();
      db.bumpSyncSeq();
    }
    if (identity.accessToken) {
      if (listJoinedChannels(db, identity).length === 0) {
        await syncIdentityChannels(db, identity).catch(() => {});
      }
    }

    const state = await buildUiState(db, loadConfig(), {
      paneId: args.paneId,
      identityId: identity.id,
      limit: 60,
    });
    const handshakePrompt =
      identity.wakeup?.autoHandshake !== false ? buildHandshakePrompt(identity) : '';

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

registerTool(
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
      : currentThread()
        ? threadIdentity(loadConfig())?.id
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
      upsertIdentityConfig({ id: targetIdentityId, target: { sessionId: '' } }, { requireAvailableFor: threadTarget() });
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

registerTool(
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

registerTool(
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
    const prompt = buildHandshakePrompt(identity);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { identityId: identity.id, prompt },
    };
  }
);
