import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath, getDataDir } from './paths.mjs';

export const DEFAULT_CONFIG = {
  schemaVersion: 3,
  userToken: '',
  refreshToken: '',
  tokenExpiresAt: 0,
  teamName: '',
  pollIntervalSec: 3,
  wakeup: {
    enabled: false,
    mode: 'active-pane', // 'active-pane' | 'send-message' | 'new-conversation'
    targetConversationId: '',
    triggerOnSelfMention: true,
    triggerOnDirectMessage: true,
    triggerOnAllMessages: false,
    triggerKeywords: [],
    watchedChannelsOnly: false,
    activeChannelOnly: true,
    cooldownSec: 0,
  },
  identities: [],
  appFactory: {
    configToken: '',
    configRefreshToken: '',
    expiresAt: 0,
    teamId: '',
    userId: '',
  },
};

function clampPollInterval(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_CONFIG.pollIntervalSec;
  return Math.max(3, Math.min(60, Math.round(num)));
}

function clampCooldown(val, fallback = 0) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(3600, Math.round(num)));
}

function clampMaxAutomatedHops(val, fallback = 10) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function clampNonNegInt(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function normalizeStringList(input) {
  if (Array.isArray(input)) {
    return Array.from(
      new Set(
        input
          .map((s) => String(s).trim())
          .filter(Boolean)
      )
    ).slice(0, 30);
  }
  if (typeof input === 'string') {
    return Array.from(
      new Set(
        input
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    ).slice(0, 30);
  }
  return [];
}

function normalizeKeywords(input) {
  return normalizeStringList(input);
}

function sanitizeIdentitySlug(rawId) {
  return String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function makeIdentityId(kind = 'bot', preferredName = '', existingIds = []) {
  const prefix = kind === 'user' ? 'user' : 'bot';
  const existing = new Set(
    Array.from(existingIds || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
  );
  let slug = sanitizeIdentitySlug(preferredName);
  if (slug.startsWith(`${prefix}-`)) {
    slug = slug.slice(prefix.length + 1);
  }
  if (!slug) {
    slug = crypto.randomBytes(3).toString('hex');
  }
  const base = `${prefix}-${slug}`.slice(0, 48);
  if (!existing.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 42)}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

export function normalizeIdentity(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kind = src.kind === 'user' ? 'user' : 'bot';
  const name = typeof src.name === 'string' ? src.name.trim() : '';
  const handle = typeof src.handle === 'string' ? src.handle.trim() : '';
  const rawId = sanitizeIdentitySlug(src.id);
  const id = rawId || makeIdentityId(kind, name || handle || src.userId || '');
  const srcWake = src.wakeup && typeof src.wakeup === 'object' ? src.wakeup : {};
  const defaultListenScope = kind === 'user' ? 'active_only' : 'all_joined';
  const listenScope =
    src.listenScope === 'all_joined' || src.listenScope === 'active_only'
      ? src.listenScope
      : defaultListenScope;

  const now = Date.now();
  return {
    id,
    kind,
    name: name || handle || id,
    handle,
    aliases: normalizeStringList(src.aliases),
    teamId: typeof src.teamId === 'string' ? src.teamId.trim() : '',
    teamName: typeof src.teamName === 'string' ? src.teamName.trim() : '',
    userId: typeof src.userId === 'string' ? src.userId.trim() : '',
    botId: typeof src.botId === 'string' ? src.botId.trim() : '',
    appId: typeof src.appId === 'string' ? src.appId.trim() : '',
    clientId: typeof src.clientId === 'string' ? src.clientId.trim() : '',
    clientSecret: typeof src.clientSecret === 'string' ? src.clientSecret.trim() : '',
    accessToken: typeof src.accessToken === 'string' ? src.accessToken.trim() : '',
    refreshToken: typeof src.refreshToken === 'string' ? src.refreshToken.trim() : '',
    tokenExpiresAt: clampNonNegInt(src.tokenExpiresAt),
    enabled: typeof src.enabled === 'boolean' ? src.enabled : true,
    listenScope,
    boundConversationId:
      typeof src.boundConversationId === 'string' ? src.boundConversationId.trim() : '',
    boundConversationAt: clampNonNegInt(src.boundConversationAt),
    wakeup: {
      enabled: typeof srcWake.enabled === 'boolean' ? srcWake.enabled : true,
      triggerOnMention:
        typeof srcWake.triggerOnMention === 'boolean' ? srcWake.triggerOnMention : true,
      triggerOnDirectMessage:
        typeof srcWake.triggerOnDirectMessage === 'boolean'
          ? srcWake.triggerOnDirectMessage
          : true,
      triggerOnAllMessages: Boolean(srcWake.triggerOnAllMessages),
      triggerKeywords: normalizeKeywords(srcWake.triggerKeywords),
      maxAutomatedHops: clampMaxAutomatedHops(srcWake.maxAutomatedHops, 10),
      cooldownSec: clampCooldown(srcWake.cooldownSec, 0),
      autoHandshake: typeof srcWake.autoHandshake === 'boolean' ? srcWake.autoHandshake : true,
    },
    createdAt: clampNonNegInt(src.createdAt) || now,
    updatedAt: clampNonNegInt(src.updatedAt) || now,
  };
}

function normalizeAppFactory(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    configToken: typeof src.configToken === 'string' ? src.configToken.trim() : '',
    configRefreshToken:
      typeof src.configRefreshToken === 'string' ? src.configRefreshToken.trim() : '',
    expiresAt: clampNonNegInt(src.expiresAt),
    teamId: typeof src.teamId === 'string' ? src.teamId.trim() : '',
    userId: typeof src.userId === 'string' ? src.userId.trim() : '',
  };
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const srcWakeup = src.wakeup && typeof src.wakeup === 'object' ? src.wakeup : {};
  const wakeupMode = ['active-pane', 'new-conversation', 'send-message'].includes(srcWakeup.mode)
    ? srcWakeup.mode
    : 'active-pane';

  const userToken = typeof src.userToken === 'string' ? src.userToken.trim() : '';
  const refreshToken = typeof src.refreshToken === 'string' ? src.refreshToken.trim() : '';
  const tokenExpiresAt = clampNonNegInt(src.tokenExpiresAt);
  const teamName = typeof src.teamName === 'string' ? src.teamName.trim() : '';

  const normalizedLegacyWakeup = {
    enabled: Boolean(srcWakeup.enabled),
    mode: wakeupMode,
    targetConversationId:
      typeof srcWakeup.targetConversationId === 'string'
        ? srcWakeup.targetConversationId.trim()
        : '',
    triggerOnSelfMention:
      typeof srcWakeup.triggerOnSelfMention === 'boolean'
        ? srcWakeup.triggerOnSelfMention
        : DEFAULT_CONFIG.wakeup.triggerOnSelfMention,
    triggerOnDirectMessage:
      typeof srcWakeup.triggerOnDirectMessage === 'boolean'
        ? srcWakeup.triggerOnDirectMessage
        : DEFAULT_CONFIG.wakeup.triggerOnDirectMessage,
    triggerOnAllMessages: Boolean(srcWakeup.triggerOnAllMessages),
    triggerKeywords: normalizeKeywords(srcWakeup.triggerKeywords),
    watchedChannelsOnly: Boolean(srcWakeup.watchedChannelsOnly),
    activeChannelOnly:
      typeof srcWakeup.activeChannelOnly === 'boolean'
        ? srcWakeup.activeChannelOnly
        : DEFAULT_CONFIG.wakeup.activeChannelOnly,
    cooldownSec: clampCooldown(srcWakeup.cooldownSec, DEFAULT_CONFIG.wakeup.cooldownSec),
  };

  let rawIdentities = Array.isArray(src.identities) ? src.identities : null;
  if (!rawIdentities && userToken) {
    rawIdentities = [
      {
        id: 'user-default',
        kind: 'user',
        name: 'Slack User',
        teamName,
        accessToken: userToken,
        refreshToken,
        tokenExpiresAt,
        listenScope: normalizedLegacyWakeup.activeChannelOnly ? 'active_only' : 'all_joined',
        boundConversationId: normalizedLegacyWakeup.targetConversationId,
        wakeup: {
          enabled: normalizedLegacyWakeup.enabled,
          triggerOnMention: normalizedLegacyWakeup.triggerOnSelfMention,
          triggerOnDirectMessage: normalizedLegacyWakeup.triggerOnDirectMessage,
          triggerOnAllMessages: normalizedLegacyWakeup.triggerOnAllMessages,
          triggerKeywords: normalizedLegacyWakeup.triggerKeywords,
          cooldownSec: normalizedLegacyWakeup.cooldownSec,
        },
      },
    ];
  }

  const seenIds = new Set();
  const identities = [];
  for (const item of rawIdentities || []) {
    if (!item || typeof item !== 'object') continue;
    const norm = normalizeIdentity(item);
    if (seenIds.has(norm.id)) continue;
    seenIds.add(norm.id);
    identities.push(norm);
  }

  return {
    schemaVersion: 3,
    userToken,
    refreshToken,
    tokenExpiresAt,
    teamName,
    pollIntervalSec: clampPollInterval(src.pollIntervalSec),
    wakeup: normalizedLegacyWakeup,
    identities,
    appFactory: normalizeAppFactory(src.appFactory),
  };
}

export function loadStoredConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return normalizeConfig({});
  }
  try {
    const text = fs.readFileSync(cfgPath, 'utf8');
    return normalizeConfig(JSON.parse(text));
  } catch {
    return normalizeConfig({});
  }
}

export const CONFIG_SCHEMA_DOCS = [
  {
    key: 'pollIntervalSec',
    type: 'integer(3..60)',
    default: 3,
    env: 'SLACK_POLL_INTERVAL_SEC',
    secret: false,
    editableByModel: true,
    description: 'Polling interval in seconds across active Slack channels and DMs (3-60).',
  },
  {
    key: 'identities',
    type: 'Identity[]',
    default: [],
    env: '',
    secret: false,
    editableByModel: false,
    description:
      'Local pool of Slack Bot (xoxb-) and human User (xoxp-) identities. Tokens and client secrets are stored in 0600 config.json and masked from models.',
  },
  {
    key: 'listenScope',
    type: 'enum(all_joined|active_only)',
    default: 'all_joined (bot) / active_only (user)',
    env: '',
    secret: false,
    editableByModel: true,
    description:
      'Per-identity channel scope: all_joined listens to every joined unmuted channel; active_only listens to the active or starred channel.',
  },
  {
    key: 'wakeup.maxAutomatedHops',
    type: 'integer(0..100)',
    default: 10,
    env: '',
    secret: false,
    editableByModel: true,
    description:
      'Circuit breaker limit for consecutive automated/bot messages in a thread without human intervention (0 = disabled).',
  },
  {
    key: 'appFactory',
    type: 'secret(AppFactory)',
    default: {},
    env: '',
    secret: true,
    editableByModel: false,
    description:
      'Slack App Configuration Token & auto-rotating refresh token (xoxe-1-) used to create Slack Bot Apps on demand via apps.manifest.create.',
  },
  {
    key: 'wakeup.enabled',
    type: 'boolean',
    default: false,
    env: 'SLACK_WAKEUP_ENABLED',
    secret: false,
    editableByModel: true,
    description:
      'Enable automatic wakeup notification on matched Slack messages (per-identity setting takes precedence in multi-identity mode).',
  },
  {
    key: 'wakeup.mode',
    type: 'enum(active-pane|send-message|new-conversation)',
    default: 'active-pane',
    env: 'SLACK_WAKEUP_MODE',
    secret: false,
    editableByModel: true,
    description:
      'Legacy wakeup dispatch mode: wake the active side panel, send-message, or new-conversation.',
  },
  {
    key: 'wakeup.targetConversationId',
    type: 'string',
    default: '',
    env: 'SLACK_WAKEUP_CONVERSATION_ID',
    secret: false,
    editableByModel: true,
    description: 'Legacy target Antigravity conversation ID (replaced by per-identity boundConversationId).',
  },
  {
    key: 'wakeup.triggerOnSelfMention',
    type: 'boolean',
    default: true,
    env: 'SLACK_WAKEUP_SELF_MENTION',
    secret: false,
    editableByModel: true,
    description: 'Trigger auto-wakeup when @identity (user ID, handle, or aliases) is mentioned.',
  },
  {
    key: 'wakeup.triggerOnDirectMessage',
    type: 'boolean',
    default: true,
    env: 'SLACK_WAKEUP_DM',
    secret: false,
    editableByModel: true,
    description: 'Trigger auto-wakeup on incoming 1:1 Direct Messages (DMs) without needing @mention.',
  },
  {
    key: 'wakeup.triggerOnAllMessages',
    type: 'boolean',
    default: false,
    env: 'SLACK_WAKEUP_ALL_MESSAGES',
    secret: false,
    editableByModel: true,
    description: 'Trigger auto-wakeup on every incoming non-self message in eligible channels.',
  },
  {
    key: 'wakeup.triggerKeywords',
    type: 'string[]',
    default: [],
    env: 'SLACK_WAKEUP_KEYWORDS',
    secret: false,
    editableByModel: true,
    description: 'Optional case-insensitive keywords that trigger auto-wakeup.',
  },
  {
    key: 'wakeup.watchedChannelsOnly',
    type: 'boolean',
    default: false,
    env: 'SLACK_WAKEUP_WATCHED_ONLY',
    secret: false,
    editableByModel: true,
    description: 'Legacy watched-channel filter (superseded by per-identity channel mute & listenScope).',
  },
  {
    key: 'wakeup.activeChannelOnly',
    type: 'boolean',
    default: true,
    env: 'SLACK_WAKEUP_ACTIVE_ONLY',
    secret: false,
    editableByModel: true,
    description: 'Legacy active-channel filter (maps to listenScope=active_only).',
  },
  {
    key: 'wakeup.cooldownSec',
    type: 'integer(0..3600)',
    default: 0,
    env: 'SLACK_WAKEUP_COOLDOWN_SEC',
    secret: false,
    editableByModel: true,
    description: 'Minimum seconds between auto-wakeup triggers per channel (0 = no cooldown).',
  },
  {
    key: 'userToken',
    type: 'secret(xoxp-/xoxe.xoxp-)',
    default: '',
    env: 'SLACK_USER_TOKEN',
    secret: true,
    editableByModel: false,
    description: 'Legacy Slack User OAuth Token (migrated automatically into identities[]).',
  },
  {
    key: 'refreshToken',
    type: 'secret(xoxe-)',
    default: '',
    env: 'SLACK_REFRESH_TOKEN',
    secret: true,
    editableByModel: false,
    description: 'Single-use rotating Slack refresh token (never exposed to the model).',
  },
  {
    key: 'tokenExpiresAt',
    type: 'number',
    default: 0,
    env: 'SLACK_TOKEN_EXPIRES_AT',
    secret: false,
    editableByModel: false,
    description: 'Epoch timestamp in milliseconds when the current rotating Slack token expires.',
  },
];

function parseEnvBool(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return undefined;
}

export function loadConfig() {
  const stored = loadStoredConfig();
  const envUser = process.env.SLACK_USER_TOKEN?.trim();
  const envRefresh = process.env.SLACK_REFRESH_TOKEN?.trim();
  const envExpiresAt = process.env.SLACK_TOKEN_EXPIRES_AT?.trim();

  const envPollInterval = process.env.SLACK_POLL_INTERVAL_SEC?.trim();
  const envWakeEnabled = parseEnvBool(process.env.SLACK_WAKEUP_ENABLED);
  const envWakeMode = process.env.SLACK_WAKEUP_MODE?.trim();
  const envWakeConvId = process.env.SLACK_WAKEUP_CONVERSATION_ID?.trim();
  const envWakeSelfMention = parseEnvBool(process.env.SLACK_WAKEUP_SELF_MENTION);
  const envWakeDm = parseEnvBool(process.env.SLACK_WAKEUP_DM);
  const envWakeAll = parseEnvBool(process.env.SLACK_WAKEUP_ALL_MESSAGES);
  const envWakeKeywords = process.env.SLACK_WAKEUP_KEYWORDS?.trim();
  const envWakeWatchedOnly = parseEnvBool(process.env.SLACK_WAKEUP_WATCHED_ONLY);
  const envWakeActiveOnly = parseEnvBool(process.env.SLACK_WAKEUP_ACTIVE_ONLY);
  const envWakeCooldown = process.env.SLACK_WAKEUP_COOLDOWN_SEC?.trim();

  const nextWakeup = {
    ...stored.wakeup,
    enabled: envWakeEnabled !== undefined ? envWakeEnabled : stored.wakeup.enabled,
    mode: envWakeMode || stored.wakeup.mode,
    targetConversationId:
      envWakeConvId !== undefined ? envWakeConvId : stored.wakeup.targetConversationId,
    triggerOnSelfMention:
      envWakeSelfMention !== undefined ? envWakeSelfMention : stored.wakeup.triggerOnSelfMention,
    triggerOnDirectMessage:
      envWakeDm !== undefined ? envWakeDm : stored.wakeup.triggerOnDirectMessage,
    triggerOnAllMessages:
      envWakeAll !== undefined ? envWakeAll : stored.wakeup.triggerOnAllMessages,
    triggerKeywords:
      envWakeKeywords !== undefined ? envWakeKeywords : stored.wakeup.triggerKeywords,
    watchedChannelsOnly:
      envWakeWatchedOnly !== undefined ? envWakeWatchedOnly : stored.wakeup.watchedChannelsOnly,
    activeChannelOnly:
      envWakeActiveOnly !== undefined ? envWakeActiveOnly : stored.wakeup.activeChannelOnly,
    cooldownSec:
      envWakeCooldown !== undefined && envWakeCooldown !== ''
        ? Number(envWakeCooldown)
        : stored.wakeup.cooldownSec,
  };

  let nextIdentities = [...stored.identities];
  const defaultIdx = nextIdentities.findIndex((item) => item.id === 'user-default');
  if (envUser || defaultIdx >= 0) {
    const base =
      defaultIdx >= 0
        ? nextIdentities[defaultIdx]
        : normalizeIdentity({
            id: 'user-default',
            kind: 'user',
            name: 'Slack User',
            teamName: stored.teamName,
          });
    const patchedDefault = normalizeIdentity({
      ...base,
      accessToken: envUser || base.accessToken,
      refreshToken: envRefresh || base.refreshToken,
      tokenExpiresAt:
        envExpiresAt !== undefined && envExpiresAt !== ''
          ? Number(envExpiresAt)
          : base.tokenExpiresAt,
      listenScope:
        envWakeActiveOnly !== undefined
          ? envWakeActiveOnly
            ? 'active_only'
            : 'all_joined'
          : base.listenScope,
      boundConversationId:
        envWakeConvId !== undefined ? envWakeConvId : base.boundConversationId,
      wakeup: {
        ...base.wakeup,
        enabled: envWakeEnabled !== undefined ? envWakeEnabled : base.wakeup.enabled,
        triggerOnMention:
          envWakeSelfMention !== undefined ? envWakeSelfMention : base.wakeup.triggerOnMention,
        triggerOnDirectMessage:
          envWakeDm !== undefined ? envWakeDm : base.wakeup.triggerOnDirectMessage,
        triggerOnAllMessages:
          envWakeAll !== undefined ? envWakeAll : base.wakeup.triggerOnAllMessages,
        triggerKeywords:
          envWakeKeywords !== undefined ? envWakeKeywords : base.wakeup.triggerKeywords,
        cooldownSec:
          envWakeCooldown !== undefined && envWakeCooldown !== ''
            ? Number(envWakeCooldown)
            : base.wakeup.cooldownSec,
      },
    });
    if (defaultIdx >= 0) {
      nextIdentities[defaultIdx] = patchedDefault;
    } else if (envUser) {
      nextIdentities = [patchedDefault, ...nextIdentities];
    }
  }

  return normalizeConfig({
    ...stored,
    userToken: envUser || stored.userToken,
    refreshToken: envRefresh || stored.refreshToken,
    tokenExpiresAt:
      envExpiresAt !== undefined && envExpiresAt !== ''
        ? Number(envExpiresAt)
        : stored.tokenExpiresAt,
    teamName: stored.teamName,
    pollIntervalSec:
      envPollInterval !== undefined && envPollInterval !== ''
        ? Number(envPollInterval)
        : stored.pollIntervalSec,
    wakeup: nextWakeup,
    identities: nextIdentities,
  });
}

function writeConfigAtomic(next) {
  const dataDir = getDataDir();
  const cfgPath = getConfigPath();
  const tmpPath = path.join(dataDir, `.config.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, cfgPath);
  fs.chmodSync(cfgPath, 0o600);
}

export function getIdentityById(cfg, identityId) {
  const target = String(identityId || '').trim().toLowerCase();
  if (!target || !cfg || !Array.isArray(cfg.identities)) return null;
  return cfg.identities.find((item) => item.id === target) || null;
}

export function upsertIdentityConfig(
  input,
  { exclusiveConversationBinding = false } = {}
) {
  const current = loadStoredConfig();
  const src = input && typeof input === 'object' ? input : {};
  const now = Date.now();
  const kind = src.kind === 'user' ? 'user' : undefined;

  let idx = -1;
  const requestedId = sanitizeIdentitySlug(src.id);
  if (requestedId) {
    idx = current.identities.findIndex((item) => item.id === requestedId);
  }
  if (idx === -1 && src.teamId && src.userId) {
    const tId = String(src.teamId).trim();
    const uId = String(src.userId).trim();
    idx = current.identities.findIndex(
      (item) =>
        (!kind || item.kind === kind) &&
        item.teamId === tId &&
        item.userId === uId
    );
  }

  const prev = idx >= 0 ? current.identities[idx] : null;
  const resolvedKind = kind || prev?.kind || 'bot';
  const resolvedId =
    prev?.id ||
    requestedId ||
    makeIdentityId(
      resolvedKind,
      src.name || src.handle || src.userId || '',
      current.identities.map((i) => i.id)
    );

  const clearTokens = src.clearTokens === true;
  const clearBound = src.clearBoundConversation === true;

  const merged = normalizeIdentity({
    ...(prev || {}),
    ...src,
    id: resolvedId,
    kind: resolvedKind,
    clientId:
      typeof src.clientId === 'string' && src.clientId.trim()
        ? src.clientId.trim()
        : prev?.clientId || '',
    clientSecret: clearTokens
      ? ''
      : typeof src.clientSecret === 'string' && src.clientSecret.trim()
        ? src.clientSecret.trim()
        : prev?.clientSecret || '',
    appId:
      typeof src.appId === 'string' && src.appId.trim()
        ? src.appId.trim()
        : prev?.appId || '',
    accessToken: clearTokens
      ? ''
      : typeof src.accessToken === 'string' && src.accessToken.trim()
        ? src.accessToken.trim()
        : prev?.accessToken || '',
    refreshToken: clearTokens
      ? ''
      : typeof src.refreshToken === 'string' && src.refreshToken.trim()
        ? src.refreshToken.trim()
        : prev?.refreshToken || '',
    tokenExpiresAt: clearTokens
      ? 0
      : src.tokenExpiresAt !== undefined
        ? src.tokenExpiresAt
        : prev?.tokenExpiresAt || 0,
    boundConversationId: clearBound
      ? ''
      : typeof src.boundConversationId === 'string' && src.boundConversationId.trim()
        ? src.boundConversationId.trim()
        : prev?.boundConversationId || '',
    boundConversationAt: clearBound
      ? 0
      : src.boundConversationAt !== undefined
        ? src.boundConversationAt
        : typeof src.boundConversationId === 'string' &&
            src.boundConversationId.trim() &&
            src.boundConversationId.trim() !== (prev?.boundConversationId || '')
          ? now
          : prev?.boundConversationAt || 0,
    wakeup: {
      ...(prev?.wakeup || {}),
      ...(src.wakeup && typeof src.wakeup === 'object' ? src.wakeup : {}),
    },
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  });

  let nextIdentities = [...current.identities];
  if (idx >= 0) {
    nextIdentities[idx] = merged;
  } else {
    nextIdentities.push(merged);
  }

  if (exclusiveConversationBinding && merged.boundConversationId) {
    nextIdentities = nextIdentities.map((item) =>
      item.id !== merged.id && item.boundConversationId === merged.boundConversationId
        ? { ...item, boundConversationId: '', boundConversationAt: 0, updatedAt: now }
        : item
    );
  }

  let nextUserToken = current.userToken;
  let nextRefreshToken = current.refreshToken;
  let nextTokenExpiresAt = current.tokenExpiresAt;
  let nextTeamName = current.teamName;
  if (merged.id === 'user-default') {
    nextUserToken = merged.accessToken;
    nextRefreshToken = merged.refreshToken;
    nextTokenExpiresAt = merged.tokenExpiresAt;
    nextTeamName = merged.teamName || nextTeamName;
  }

  const next = normalizeConfig({
    ...current,
    userToken: nextUserToken,
    refreshToken: nextRefreshToken,
    tokenExpiresAt: nextTokenExpiresAt,
    teamName: nextTeamName,
    identities: nextIdentities,
  });

  writeConfigAtomic(next);
  const config = loadConfig();
  return {
    config,
    identity: getIdentityById(config, merged.id),
  };
}

export function removeIdentityConfig(identityId) {
  const current = loadStoredConfig();
  const target = String(identityId || '').trim().toLowerCase();
  const nextIdentities = current.identities.filter((item) => item.id !== target);
  const clearingDefault = target === 'user-default';

  const next = normalizeConfig({
    ...current,
    ...(clearingDefault
      ? { userToken: '', refreshToken: '', tokenExpiresAt: 0, teamName: '' }
      : {}),
    identities: nextIdentities,
  });
  writeConfigAtomic(next);
  return loadConfig();
}

export function saveAppFactoryConfig(patch) {
  const current = loadStoredConfig();
  const p = patch && typeof patch === 'object' ? patch : {};
  let nextFactory;
  if (p.clear === true) {
    nextFactory = {
      configToken: '',
      configRefreshToken: '',
      expiresAt: 0,
      teamId: '',
      userId: '',
    };
  } else {
    nextFactory = {
      configToken:
        typeof p.configToken === 'string' && p.configToken.trim()
          ? p.configToken.trim()
          : current.appFactory.configToken,
      configRefreshToken:
        typeof p.configRefreshToken === 'string' && p.configRefreshToken.trim()
          ? p.configRefreshToken.trim()
          : current.appFactory.configRefreshToken,
      expiresAt: p.expiresAt !== undefined ? clampNonNegInt(p.expiresAt) : current.appFactory.expiresAt,
      teamId: typeof p.teamId === 'string' ? p.teamId.trim() : current.appFactory.teamId,
      userId: typeof p.userId === 'string' ? p.userId.trim() : current.appFactory.userId,
    };
  }

  const next = normalizeConfig({
    ...current,
    appFactory: nextFactory,
  });
  writeConfigAtomic(next);
  return loadConfig();
}

export function saveConfig(patch) {
  const current = loadStoredConfig();
  const p = patch && typeof patch === 'object' ? patch : {};

  let nextUserToken = current.userToken;
  let nextRefreshToken = current.refreshToken;
  let nextTokenExpiresAt = current.tokenExpiresAt;
  let nextIdentities = [...current.identities];

  if (p.clearUserToken === true) {
    nextUserToken = '';
    nextRefreshToken = '';
    nextTokenExpiresAt = 0;
    if (!Array.isArray(p.identities)) {
      nextIdentities = nextIdentities.filter((item) => item.id !== 'user-default');
    }
  } else {
    if (typeof p.userToken === 'string' && p.userToken.trim()) {
      nextUserToken = p.userToken.trim();
    }
    if (typeof p.refreshToken === 'string') {
      nextRefreshToken = p.refreshToken.trim();
    }
    if (p.tokenExpiresAt !== undefined) {
      nextTokenExpiresAt = clampNonNegInt(p.tokenExpiresAt);
    }
  }

  if (Array.isArray(p.identities)) {
    nextIdentities = p.identities;
  } else if (typeof p.userToken === 'string' && p.userToken.trim()) {
    const existingDefault = nextIdentities.find((item) => item.id === 'user-default');
    const updatedDefault = normalizeIdentity({
      ...(existingDefault || { id: 'user-default', kind: 'user', name: 'Slack User' }),
      accessToken: nextUserToken,
      refreshToken: nextRefreshToken,
      tokenExpiresAt: nextTokenExpiresAt,
      teamName: typeof p.teamName === 'string' ? p.teamName.trim() : current.teamName,
    });
    if (existingDefault) {
      nextIdentities = nextIdentities.map((item) =>
        item.id === 'user-default' ? updatedDefault : item
      );
    } else {
      nextIdentities = [updatedDefault, ...nextIdentities];
    }
  }

  const nextTeamName = typeof p.teamName === 'string' ? p.teamName.trim() : current.teamName;

  const next = normalizeConfig({
    ...current,
    userToken: nextUserToken,
    refreshToken: nextRefreshToken,
    tokenExpiresAt: nextTokenExpiresAt,
    teamName: nextTeamName,
    pollIntervalSec: p.pollIntervalSec ?? current.pollIntervalSec,
    wakeup: {
      ...current.wakeup,
      ...(p.wakeup && typeof p.wakeup === 'object' ? p.wakeup : {}),
    },
    identities: nextIdentities,
    appFactory:
      p.appFactory && typeof p.appFactory === 'object'
        ? { ...current.appFactory, ...p.appFactory }
        : current.appFactory,
  });

  writeConfigAtomic(next);
  return loadConfig();
}

export function maskToken(token) {
  if (!token || typeof token !== 'string') return '';
  const trimmed = token.trim();
  if (trimmed.length <= 10) return '••••';
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}

export function getSafeIdentitySummary(identity, runtime = {}) {
  if (!identity || typeof identity !== 'object') return null;
  return {
    id: identity.id,
    kind: identity.kind,
    name: identity.name,
    handle: identity.handle,
    aliases: [...(identity.aliases || [])],
    teamId: identity.teamId,
    teamName: identity.teamName,
    userId: identity.userId,
    botId: identity.botId,
    appId: identity.appId,
    hasClientCredentials: Boolean(identity.clientId && identity.clientSecret),
    hasAccessToken: Boolean(identity.accessToken),
    accessTokenMasked: maskToken(identity.accessToken),
    hasRefreshToken: Boolean(identity.refreshToken),
    refreshTokenMasked: maskToken(identity.refreshToken),
    tokenExpiresAt: identity.tokenExpiresAt || 0,
    enabled: Boolean(identity.enabled),
    listenScope: identity.listenScope || (identity.kind === 'user' ? 'active_only' : 'all_joined'),
    boundConversationId: identity.boundConversationId || '',
    boundConversationAt: identity.boundConversationAt || 0,
    canRemoteSearch: identity.kind === 'user',
    wakeup: {
      enabled: Boolean(identity.wakeup?.enabled),
      triggerOnMention: identity.wakeup?.triggerOnMention !== false,
      triggerOnDirectMessage: identity.wakeup?.triggerOnDirectMessage !== false,
      triggerOnAllMessages: Boolean(identity.wakeup?.triggerOnAllMessages),
      triggerKeywords: [...(identity.wakeup?.triggerKeywords || [])],
      maxAutomatedHops: Number(identity.wakeup?.maxAutomatedHops ?? 10),
      cooldownSec: Number(identity.wakeup?.cooldownSec ?? 0),
      autoHandshake: identity.wakeup?.autoHandshake !== false,
    },
    createdAt: identity.createdAt || 0,
    updatedAt: identity.updatedAt || 0,
    ...runtime,
  };
}

export function getSafeAppFactorySummary(appFactory, authNotice = null) {
  const f = appFactory && typeof appFactory === 'object' ? appFactory : {};
  return {
    configured: Boolean(f.configToken || f.configRefreshToken),
    hasConfigToken: Boolean(f.configToken),
    configTokenMasked: maskToken(f.configToken),
    hasRefreshToken: Boolean(f.configRefreshToken),
    refreshTokenMasked: maskToken(f.configRefreshToken),
    expiresAt: f.expiresAt || 0,
    teamId: f.teamId || '',
    userId: f.userId || '',
    authNotice: authNotice || null,
  };
}

export function getSafeConfigSummary(cfg = loadConfig()) {
  const identities = (cfg.identities || []).map((id) => getSafeIdentitySummary(id));
  return {
    schemaVersion: 3,
    hasUserToken: Boolean(cfg.userToken),
    userTokenMasked: maskToken(cfg.userToken),
    hasRefreshToken: Boolean(cfg.refreshToken),
    refreshTokenMasked: maskToken(cfg.refreshToken),
    tokenExpiresAt: cfg.tokenExpiresAt,
    teamName: cfg.teamName,
    pollIntervalSec: cfg.pollIntervalSec,
    identities,
    appFactory: getSafeAppFactorySummary(cfg.appFactory),
    wakeup: {
      enabled: cfg.wakeup.enabled,
      mode: cfg.wakeup.mode,
      targetConversationId: cfg.wakeup.targetConversationId,
      triggerOnSelfMention: cfg.wakeup.triggerOnSelfMention,
      triggerOnDirectMessage: cfg.wakeup.triggerOnDirectMessage,
      triggerOnAllMessages: cfg.wakeup.triggerOnAllMessages,
      triggerKeywords: [...cfg.wakeup.triggerKeywords],
      watchedChannelsOnly: cfg.wakeup.watchedChannelsOnly,
      activeChannelOnly: cfg.wakeup.activeChannelOnly,
      cooldownSec: cfg.wakeup.cooldownSec,
    },
  };
}

export function getConfigWithSchema(cfg = loadConfig()) {
  return {
    configPath: getConfigPath(),
    values: getSafeConfigSummary(cfg),
    schema: CONFIG_SCHEMA_DOCS,
  };
}
