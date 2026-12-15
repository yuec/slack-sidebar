// Configuration and poller status.
import { z } from 'zod';
import {
  getConfigWithSchema,
  getIdentityById,
  getSafeConfigSummary,
  getSafeIdentitySummary,
  loadConfig,
  saveConfig,
  upsertIdentityConfig,
} from '../../shared/config.mjs';
import { getDb } from '../../shared/db.mjs';
import { getAgentApiResolution } from '../../shared/paths.mjs';
import {
  ACTIVE_HOST,
  ACTIVE_POLL_MODE,
  CAPABILITIES_CATALOG,
  getScopedHostAdapters,
  threadTarget,
} from '../context.mjs';
import { registerTool } from '../register-tool.mjs';
import {
  buildRuntimeIdentities,
  buildUiState,
  getSidecarHealth,
  resolveModelIdentity,
  visibleInbox,
} from '../state.mjs';
import { currentThread, threadIdentity } from '../thread-context.mjs';

registerTool(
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
    const hostAdapters = getScopedHostAdapters(cfg);
    const safeConfig = getSafeConfigSummary(cfg);
    const identities = buildRuntimeIdentities(db, cfg);
    const scopedId = currentThread() ? threadIdentity(cfg)?.id : args.identityId;
    const inboxLogs = scopedId
      ? visibleInbox(db, getIdentityById(cfg, scopedId), { limit: 15 })
      : !currentThread() && identities.length > 0
        ? identities
            .flatMap((i) => visibleInbox(db, i, { limit: 6 }))
            .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
            .slice(0, 15)
        : [];

    const text = [
      `Sidecar status: ${sidecar.status} (running=${sidecar.running}, host=${ACTIVE_HOST}, pollMode=${ACTIVE_POLL_MODE}, poll=${safeConfig.pollIntervalSec}s)`,
      `agentapi: found=${agentApi.found} (${agentApi.bin}, source=${agentApi.source})`,
      `Host adapters: ${hostAdapters.map((a) => `${a.id}=${a.found ? a.source : 'missing'}`).join(', ')}`,
      `App Factory configured: ${safeConfig.appFactory.configured}`,
      `Identities (${identities.length}): ${identities.map((i) => `${i.id}[${i.kind}:@${i.name}, target=${i.target?.adapter || ACTIVE_HOST}, ch=${i.channelCount}, conv=${i.target.sessionId || 'none'}]`).join(', ') || 'none'}`,
      `Recent inbox (${inboxLogs.length}): ${inboxLogs.map((w) => `[${w.status}/${w.delivery_mode || '-'}] ${w.identity_id} ${w.channel_id} (${w.matched_rule})`).join('; ') || 'none'}`,
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        sidecar,
        agentApi,
        activeHostId: ACTIVE_HOST,
        pollMode: ACTIVE_POLL_MODE,
        hostAdapters,
        config: safeConfig,
        identities,
        inboxLogs,
      },
    };
  }
);

registerTool(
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
      `Schema v${cfg.schemaVersion} | Mode: Live | Poll: ${cfg.pollIntervalSec}s | App Factory: ${configWithSchema.values.appFactory.configured}`,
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

registerTool(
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

    const hasIdentityFields =
      args.listenScope !== undefined ||
      args.aliases !== undefined ||
      typeof args.enabled === 'boolean' ||
      (args.wakeup && typeof args.wakeup === 'object');

    let updatedIdentity = null;
    if (hasIdentityFields) {
      const { identity: target, error } = resolveModelIdentity(cfg, args.identityId);
      if (error) {
        return { isError: true, content: [{ type: 'text', text: error }] };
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

      const res = upsertIdentityConfig(idPatch, { requireAvailableFor: threadTarget() });
      cfg = res.config;
      updatedIdentity = getSafeIdentitySummary(res.identity);
    }
    if (args.pollIntervalSec !== undefined) cfg = saveConfig({ pollIntervalSec: args.pollIntervalSec });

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

registerTool(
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
      target: z
        .object({
          adapter: z.string().optional(),
          sessionId: z.string().optional(),
          cwd: z.string().optional(),
          bin: z.string().optional(),
          model: z.string().optional(),
          timeoutSec: z.number().optional(),
          autoCreateSession: z.boolean().optional(),
          permissionMode: z
            .enum(['dontAsk', 'acceptEdits', 'plan', 'default', 'bypassPermissions'])
            .optional(),
          allowedTools: z.union([z.array(z.string()), z.string()]).optional(),
          sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
          approveForMe: z.boolean().optional(),
          trust: z.boolean().optional(),
          skipGitRepoCheck: z.boolean().optional(),
          extraArgs: z.array(z.string()).optional(),
        })
        .optional(),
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
      if (args.target && typeof args.target === 'object') patch.target = args.target;
      if (args.clearBoundConversation) patch.target = { ...patch.target, sessionId: '' };
      if (args.wakeup && typeof args.wakeup === 'object') patch.wakeup = args.wakeup;

      if (currentThread() && patch.target) {
        patch.target = { ...patch.target, ...threadTarget() };
      }
      const res = upsertIdentityConfig(patch, { requireAvailableFor: threadTarget() });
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
