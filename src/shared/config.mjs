import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getSafeTargetSummary, listHostAdapterIds, listHostAdapters, normalizeIdentityTarget } from '../hosts/index.mjs';
import { getConfigPath, getDataDir, getDbPath } from './paths.mjs';

const DEFAULT_CONFIG = {
  schemaVersion: 4,
  pollIntervalSec: 3,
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

function makeIdentityId(kind = 'bot', preferredName = '', existingIds = []) {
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

  const target = normalizeIdentityTarget(src.target);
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
    boundConversationAt: clampNonNegInt(src.boundConversationAt),
    target,
    wakeup: {
      enabled: typeof srcWake.enabled === 'boolean' ? srcWake.enabled : true,
      triggerOnMention:
        typeof srcWake.triggerOnMention === 'boolean' ? srcWake.triggerOnMention : true,
      triggerOnDirectMessage: kind === 'user' && srcWake.triggerOnDirectMessage !== false,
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

// The manager app of each workspace, by team ID (src/shared/app-manager.mjs).
function normalizeAppManagers(raw) {
  const out = {};
  for (const [teamId, src] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const text = (key) => (typeof src?.[key] === 'string' ? src[key].trim() : '');
    if (!teamId || !text('appId')) continue;
    out[teamId] = {
      appId: text('appId'),
      clientId: text('clientId'),
      clientSecret: text('clientSecret'),
      accessToken: text('accessToken'),
      refreshToken: text('refreshToken'),
      tokenExpiresAt: clampNonNegInt(src.tokenExpiresAt),
    };
  }
  return out;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawIdentities = Array.isArray(src.identities) ? src.identities : [];
  const seenIds = new Set();
  const identities = [];
  for (const item of rawIdentities) {
    if (!item || typeof item !== 'object') continue;
    const norm = normalizeIdentity(item);
    if (seenIds.has(norm.id)) continue;
    seenIds.add(norm.id);
    identities.push(norm);
  }

  return {
    schemaVersion: DEFAULT_CONFIG.schemaVersion,
    pollIntervalSec: clampPollInterval(src.pollIntervalSec),
    identities,
    appFactory: normalizeAppFactory(src.appFactory),
    appManagers: normalizeAppManagers(src.appManagers),
  };
}

function loadStoredConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return normalizeConfig({});
  }
  const text = fs.readFileSync(cfgPath, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON.parse can include part of a credential in its error message.
    throw new Error('Invalid Slack Sidebar config JSON. Correct the file before updating any identity.');
  }
  if (raw?.schemaVersion !== DEFAULT_CONFIG.schemaVersion) {
    throw new Error('Unsupported Slack Sidebar config schema. Start with an empty host profile.');
  }
  return normalizeConfig(raw);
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
    key: 'identities[].target',
    type: 'HostTarget',
    default: '{ adapter: <the adapter of this host\'s conversations>, sessionId: "", cwd: "", ... }',
    env: listHostAdapters().map((host) => host.binary?.envVar).filter(Boolean).join(' / '),
    secret: false,
    editableByModel: false,
    description:
      `Per-identity offline dispatch target adapter (${listHostAdapterIds().join(', ')}), sessionId, cwd, and CLI execution policy.`,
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
    key: 'appManagers',
    type: 'secret(AppManager by team ID)',
    default: {},
    env: '',
    secret: true,
    editableByModel: false,
    description:
      'The Slack app of each workspace that installs token-added Bots again when they need new scopes. Slack ties a Bot app to its manager for good, so keep it.',
  },
  ...[
    ['enabled', 'boolean', true, 'Notify the bound session when a Slack event matches.'],
    ['triggerOnMention', 'boolean', true, 'Match a mention of this identity.'],
    ['triggerOnDirectMessage', 'boolean', true, 'Match direct messages for human accounts only. Always off for Bots.'],
    ['triggerOnAllMessages', 'boolean', false, 'Match every incoming message in scope.'],
    ['triggerKeywords', 'string[]', [], 'Match one or more configured keywords.'],
    ['cooldownSec', 'integer(0..3600)', 0, 'Minimum interval between notifications for a channel.'],
  ].map(([name, type, value, description]) => ({
    key: 'wakeup.' + name, type, default: value, description, env: '', secret: false, editableByModel: true,
  })),
];

export function loadConfig() {
  const config = loadStoredConfig();
  const interval = process.env.SLACK_POLL_INTERVAL_SEC?.trim();
  if (interval) config.pollIntervalSec = clampPollInterval(interval);
  return config;
}

// Each desktop thread can run its own MCP process. A rename protects readers
// from partial files, but the entire read/modify/rename must be serialized too.
function withConfigWriteLock(update) {
  const lock = new DatabaseSync(getDbPath());
  try {
    lock.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const result = update();
    lock.exec('COMMIT');
    return result;
  } finally {
    lock.close();
  }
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

export function upsertIdentityConfig(input, options) {
  return withConfigWriteLock(() => upsertLocked(input, options));
}

function upsertLocked(
  input,
  { exclusiveConversationBinding = false, requireAvailableFor = null } = {}
) {
  const current = loadStoredConfig();
  const src = input && typeof input === 'object' ? input : {};
  const now = Date.now();
  const kind = ['user', 'bot'].includes(src.kind) ? src.kind : undefined;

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
  if (requireAvailableFor && prev?.target.sessionId &&
      (prev.target.adapter !== requireAvailableFor.adapter || prev.target.sessionId !== requireAvailableFor.sessionId)) {
    throw new Error('该身份已绑定其他对话，请在身份列表中确认接管。');
  }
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
  const prevSession = prev?.target.sessionId || '';
  const srcTargetObj = src.target && typeof src.target === 'object' ? src.target : {};
  const prevTargetObj = prev?.target && typeof prev.target === 'object' ? { ...prev.target } : {};
  const adapterChanged =
    typeof srcTargetObj.adapter === 'string' &&
    srcTargetObj.adapter.trim().toLowerCase() !== (prevTargetObj.adapter || '');
  if (adapterChanged && typeof srcTargetObj.autoCreateSession !== 'boolean') {
    delete prevTargetObj.autoCreateSession;
  }

  const nextTarget = normalizeIdentityTarget({
    ...prevTargetObj,
    ...srcTargetObj,
  });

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
    boundConversationAt: !nextTarget.sessionId
      ? 0
      : nextTarget.sessionId !== prevSession
        ? now
        : prev?.boundConversationAt || now,
    target: nextTarget,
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

  if (exclusiveConversationBinding && merged.target?.sessionId) {
    nextIdentities = nextIdentities.map((item) =>
      item.id !== merged.id &&
      item.target.adapter === merged.target.adapter &&
      item.target.sessionId === merged.target.sessionId
        ? {
            ...item,
            boundConversationAt: 0,
            target: { ...(item.target || {}), sessionId: '' },
            updatedAt: now,
          }
        : item
    );
  }

  const next = normalizeConfig({ ...current, identities: nextIdentities });
  writeConfigAtomic(next);
  const config = loadConfig();
  return {
    config,
    identity: getIdentityById(config, merged.id),
  };
}

export function removeIdentityConfig(identityId) {
  return withConfigWriteLock(() => removeIdentityLocked(identityId));
}

function removeIdentityLocked(identityId) {
  const current = loadStoredConfig();
  const target = String(identityId || '').trim().toLowerCase();
  const nextIdentities = current.identities.filter((item) => item.id !== target);
  const next = normalizeConfig({ ...current, identities: nextIdentities });
  writeConfigAtomic(next);
  return loadConfig();
}

export function saveAppFactoryConfig(patch) {
  return withConfigWriteLock(() => saveAppFactoryLocked(patch));
}

function saveAppFactoryLocked(patch) {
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
    const configToken = typeof p.configToken === 'string' ? p.configToken.trim() : '';
    // What was saved about another token does not hold for a new one.
    const kept =
      !configToken || configToken === current.appFactory.configToken ? current.appFactory : normalizeAppFactory();
    nextFactory = {
      configToken: configToken || kept.configToken,
      configRefreshToken:
        typeof p.configRefreshToken === 'string' && p.configRefreshToken.trim()
          ? p.configRefreshToken.trim()
          : kept.configRefreshToken,
      expiresAt: p.expiresAt !== undefined ? clampNonNegInt(p.expiresAt) : kept.expiresAt,
      teamId: typeof p.teamId === 'string' ? p.teamId.trim() : kept.teamId,
      userId: typeof p.userId === 'string' ? p.userId.trim() : kept.userId,
    };
  }

  const next = normalizeConfig({
    ...current,
    appFactory: nextFactory,
  });
  writeConfigAtomic(next);
  return loadConfig();
}

// Saves the manager app of a workspace, or forgets it when patch is null.
export function saveAppManager(teamId, patch) {
  return withConfigWriteLock(() => {
    const current = loadStoredConfig();
    const appManagers = { ...current.appManagers, [teamId]: patch && { ...current.appManagers[teamId], ...patch } };
    writeConfigAtomic(normalizeConfig({ ...current, appManagers }));
    return loadConfig().appManagers[teamId] || null;
  });
}

export function saveConfig({ pollIntervalSec } = {}) {
  return withConfigWriteLock(() => {
    const current = loadStoredConfig();
    writeConfigAtomic({ ...current, pollIntervalSec: clampPollInterval(pollIntervalSec ?? current.pollIntervalSec) });
    return loadConfig();
  });
}

function maskToken(token) {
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
    boundConversationAt: identity.boundConversationAt || 0,
    target: getSafeTargetSummary(identity.target),
    canRemoteSearch: identity.kind === 'user',
    wakeup: {
      enabled: Boolean(identity.wakeup?.enabled),
      triggerOnMention: identity.wakeup?.triggerOnMention !== false,
      triggerOnDirectMessage: identity.kind === 'user' && identity.wakeup?.triggerOnDirectMessage !== false,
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
    schemaVersion: cfg.schemaVersion,
    pollIntervalSec: cfg.pollIntervalSec,
    identities,
    appFactory: getSafeAppFactorySummary(cfg.appFactory),
  };
}

export function getConfigWithSchema(cfg = loadConfig()) {
  return {
    configPath: getConfigPath(),
    values: getSafeConfigSummary(cfg),
    schema: CONFIG_SCHEMA_DOCS,
  };
}
