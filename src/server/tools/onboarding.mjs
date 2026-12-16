// Adding identities: Bot tokens, Slack OAuth, the App Factory and new Bots.
import { z } from 'zod';
import { buildHandshakePrompt } from '../../hosts/index.mjs';
import {
  getIdentityById,
  getSafeAppFactorySummary,
  getSafeConfigSummary,
  loadConfig,
  saveAppFactoryConfig,
} from '../../shared/config.mjs';
import { checkBotScopes, isTokenBot, prepareBotScopes, recordBotScopes } from '../../shared/bot-scopes.mjs';
import { getDb } from '../../shared/db.mjs';
import {
  buildCreateBotAppUrl,
  ensureBotAppScopes,
  formatBotManifestYaml,
  rotateSlackConfigToken,
  validateNewBotEnglishName,
} from '../../shared/oauth.mjs';
import {
  syncIdentityChannelHistory,
  syncIdentityChannels,
  syncIdentityWorkspaceUsers,
  verifyIdentityToken,
} from '../../shared/slack-api.mjs';
import { LEASE_TTL_MS, oauthManager, prepareBot, saveBoundIdentity } from '../context.mjs';
import { registerTool } from '../register-tool.mjs';
import { buildRuntimeIdentities, buildUiState, resolveModelIdentity } from '../state.mjs';
import { belongsToThread, currentThread } from '../thread-context.mjs';

registerTool(
  'app_get_bot_manifest',
  {
    title: 'App Get Bot Manifest YAML',
    description: 'Generate a copyable Slack Bot App YAML manifest and creation URL.',
    inputSchema: {
      name: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const botName = String(args.name || '').trim() || 'Slack Agent';
    // A manifest made by hand is installed from Slack's own page: no redirect.
    const manifestOpts = {
      name: botName,
      displayName: botName,
      includeOAuthRedirect: false,
    };
    const yaml = formatBotManifestYaml(manifestOpts);
    const createAppUrl = buildCreateBotAppUrl(manifestOpts);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        yaml,
        createAppUrl,
      },
    };
  }
);

registerTool(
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
    // A new token for a saved Bot has to be that Bot's own.
    const replaced = args.existingIdentityId ? getIdentityById(loadConfig(), args.existingIdentityId) : null;
    if (replaced?.userId && (replaced.userId !== verified.userId || replaced.teamId !== verified.teamId)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `这个 Token 属于 @${verified.userName || verified.userId}，不是 @${replaced.name}。` }],
      };
    }
    const cleanName = String(args.name || '').trim();
    const resolvedName = cleanName || verified.userName || 'Slack Bot';

    const { config: nextCfg, identity } = saveBoundIdentity({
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
    }, currentThread());
    oauthManager.cancel();

    db.setKv(`identity_auth_notice:${identity.id}`, null);
    recordBotScopes(db, identity, verified.scopes);
    db.claimIdentityLease(identity.id, args.paneId, {
      force: true,
      ttlMs: LEASE_TTL_MS,
    });

    await syncIdentityWorkspaceUsers(db, identity).catch(() => {});
    db.reconcileAllCachedUserNames();
    const syncRes = await syncIdentityChannels(db, identity).catch(() => ({ channels: [] }));
    const channels = syncRes.channels || [];
    // A new token for a saved Bot keeps the channel that was open.
    const lastChannelId = db.getLastIdentityView(identity.id)?.channelId;
    const initialChannel = channels.find((c) => c.id === lastChannelId) || channels[0] || null;
    if (initialChannel) {
      db.setLastIdentityView(identity.id, initialChannel.id, null);
      db.touchIdentityLease(identity.id, args.paneId, {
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
      identity.wakeup?.autoHandshake !== false ? buildHandshakePrompt(identity) : '';

    return {
      content: [{ type: 'text', text: `added:${identity.id}` }],
      structuredContent: {
        ...state,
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

registerTool(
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

registerTool(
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

registerTool(
  'app_create_bot_via_factory',
  {
    title: 'App Create Bot via Slack App Factory',
    description: 'Create a dedicated Slack Bot App via apps.manifest.create and start OAuth install flow.',
    inputSchema: {
      paneId: z.string(),
      name: z.string().min(1),
      allowDuplicate: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const botName = String(args.name || '').trim().replace(/^@+/, '');
    // The Bot's display name is its name.
    const displayName = botName;
    const nameCheck = validateNewBotEnglishName(botName);
    if (!nameCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: nameCheck.error }],
      };
    }
    const normalizeBotNameKey = (value) =>
      String(value || '')
        .trim()
        .replace(/^@+/, '')
        .toLowerCase();

    if (args.allowDuplicate !== true) {
      const cfg = loadConfig();
      const targetKeys = new Set(
        [normalizeBotNameKey(botName)].filter(Boolean)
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

    const created = await prepareBot(db, botName, displayName, args.allowDuplicate);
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
        seq: db.getSyncSeq(),
      },
    };
  }
);

registerTool(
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
            text: '该 Bot 是粘贴 xoxb- Token 接入的，请在「设置」里点「补上权限」，或粘贴新的 Token。',
          },
        ],
      };
    }

    const app = identity.kind === 'bot' ? await ensureBotAppScopes(db, identity.appId) : null;
    const oauthStatus = await oauthManager.start({
      kind: identity.kind,
      ...(app
        ? {
            clientId: identity.clientId,
            clientSecret: identity.clientSecret,
            appId: identity.appId,
            botScopes: app.scopes,
            note: app.problem ? `但是新权限没有加上：${app.problem}` : '',
          }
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

// Both scope tools answer with the bound Bot alone: its scopeGap says what is
// missing and what to do next, and is null once the token holds everything.
function scopeTool(work) {
  return async (args) => {
    const db = getDb();
    const { identity, error } = resolveModelIdentity(loadConfig(), args.identityId);
    if (error || !isTokenBot(identity)) {
      return { isError: true, content: [{ type: 'text', text: error || '这个身份请用「重新授权」更新权限。' }] };
    }
    await work(db, identity, args);
    // Read again: the Bot may have got a new token.
    const current = getIdentityById(loadConfig(), identity.id) || identity;
    const boundIdentity = buildRuntimeIdentities(db, { identities: [current] })[0];
    return {
      content: [{ type: 'text', text: boundIdentity.scopeGap?.step || 'complete' }],
      structuredContent: { boundIdentity },
    };
  };
}

registerTool(
  'app_check_bot_scopes',
  {
    title: 'App Check Bot Scopes',
    description: 'Read which Slack scopes the token of a Bot added by xoxb- token lacks.',
    inputSchema: {
      identityId: z.string(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  scopeTool(checkBotScopes)
);

registerTool(
  'app_prepare_bot_scopes',
  {
    title: 'App Prepare Bot Scopes',
    description:
      'Give a Bot added by xoxb- token its missing scopes: the manager app installs its Slack app again. Returns the page to allow the manager on, or, byHand, the page where the user installs the app.',
    inputSchema: {
      identityId: z.string(),
      byHand: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  scopeTool(prepareBotScopes)
);

registerTool(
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
      if (args.paneId && belongsToThread(ident) && args.paneId !== oauthStatus.paneId) {
        // The initiating iframe was replaced while the browser was open.
        db.claimIdentityLease(ident.id, args.paneId, { force: true, ttlMs: LEASE_TTL_MS });
      }
      const state = await buildUiState(db, cfg, {
        paneId: args.paneId || oauthStatus.paneId || null,
        identityId: targetId,
        limit: 60,
      });
      const handshakePrompt =
        ident && ident.wakeup?.autoHandshake !== false
          ? buildHandshakePrompt(ident)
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

registerTool(
  'app_cancel_oauth',
  {
    title: 'App Cancel OAuth Login',
    description: 'Cancel the OAuth listener belonging to this thread or pane.',
    inputSchema: { paneId: z.string().optional() },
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
