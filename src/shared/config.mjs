import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath, getDataDir } from './paths.mjs';

export const DEFAULT_CONFIG = {
  userToken: '',
  botToken: '',
  appToken: '',
  oauthClientId: '',
  oauthClientSecret: '',
  oauthPort: 29481,
  teamName: '',
  sendAs: 'auto', // 'auto' | 'user' | 'bot'
  demoMode: true,
  pollIntervalSec: 5,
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
};

function clampPollInterval(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_CONFIG.pollIntervalSec;
  return Math.max(3, Math.min(60, Math.round(num)));
}

function clampCooldown(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_CONFIG.wakeup.cooldownSec;
  return Math.max(0, Math.min(3600, Math.round(num)));
}

function clampOauthPort(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_CONFIG.oauthPort;
  const rounded = Math.round(num);
  if (rounded < 1024 || rounded > 65535) return DEFAULT_CONFIG.oauthPort;
  return rounded;
}

function normalizeKeywords(input) {
  if (Array.isArray(input)) {
    return input
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 30);
  }
  if (typeof input === 'string') {
    return input
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 30);
  }
  return [...DEFAULT_CONFIG.wakeup.triggerKeywords];
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const srcWakeup = src.wakeup && typeof src.wakeup === 'object' ? src.wakeup : {};
  const sendAs = ['auto', 'user', 'bot'].includes(src.sendAs) ? src.sendAs : 'auto';
  const wakeupMode = ['active-pane', 'new-conversation', 'send-message'].includes(srcWakeup.mode)
    ? srcWakeup.mode
    : 'active-pane';

  const userToken = typeof src.userToken === 'string' ? src.userToken.trim() : '';
  const botToken = typeof src.botToken === 'string' ? src.botToken.trim() : '';
  const appToken = typeof src.appToken === 'string' ? src.appToken.trim() : '';
  const oauthClientId = typeof src.oauthClientId === 'string' ? src.oauthClientId.trim() : '';
  const oauthClientSecret = typeof src.oauthClientSecret === 'string' ? src.oauthClientSecret.trim() : '';
  const teamName = typeof src.teamName === 'string' ? src.teamName.trim() : '';

  const hasAnyToken = Boolean(userToken || botToken || appToken);
  const demoMode = typeof src.demoMode === 'boolean' ? src.demoMode : !hasAnyToken;

  return {
    userToken,
    botToken,
    appToken,
    oauthClientId,
    oauthClientSecret,
    oauthPort: clampOauthPort(src.oauthPort),
    teamName,
    sendAs,
    demoMode,
    pollIntervalSec: clampPollInterval(src.pollIntervalSec),
    wakeup: {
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
      cooldownSec: clampCooldown(srcWakeup.cooldownSec),
    },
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
    key: 'demoMode',
    type: 'boolean',
    default: true,
    env: 'SLACK_DEMO_MODE',
    secret: false,
    editableByModel: true,
    description: 'Enable local Demo mode with simulated Slack channels and messages.',
  },
  {
    key: 'sendAs',
    type: 'enum(auto|user|bot)',
    default: 'auto',
    env: 'SLACK_SEND_AS',
    secret: false,
    editableByModel: true,
    description: 'Default sender identity when posting messages to Slack (recommended: user or auto).',
  },
  {
    key: 'pollIntervalSec',
    type: 'integer(3..60)',
    default: 5,
    env: 'SLACK_POLL_INTERVAL_SEC',
    secret: false,
    editableByModel: true,
    description: 'Fallback polling interval in seconds for User Token (slows down to >=15s safety net while user Socket Mode is connected).',
  },
  {
    key: 'wakeup.enabled',
    type: 'boolean',
    default: false,
    env: 'SLACK_WAKEUP_ENABLED',
    secret: false,
    editableByModel: true,
    description: 'Enable automatic wakeup notification on matched Slack messages (via active side panel or background Sidecar).',
  },
  {
    key: 'wakeup.mode',
    type: 'enum(active-pane|send-message|new-conversation)',
    default: 'active-pane',
    env: 'SLACK_WAKEUP_MODE',
    secret: false,
    editableByModel: true,
    description: 'Wakeup dispatch mode: wake the conversation owning the active side panel, append to a target conversation, or create a new conversation.',
  },
  {
    key: 'wakeup.targetConversationId',
    type: 'string',
    default: '',
    env: 'SLACK_WAKEUP_CONVERSATION_ID',
    secret: false,
    editableByModel: true,
    description: 'Target Antigravity conversation ID when wakeup.mode is send-message.',
  },
  {
    key: 'wakeup.triggerOnSelfMention',
    type: 'boolean',
    default: true,
    env: 'SLACK_WAKEUP_SELF_MENTION',
    secret: false,
    editableByModel: true,
    description: 'Trigger auto-wakeup when @me (your Slack user ID or username) is mentioned.',
  },
  {
    key: 'wakeup.triggerOnDirectMessage',
    type: 'boolean',
    default: true,
    env: 'SLACK_WAKEUP_DM',
    secret: false,
    editableByModel: true,
    description: 'Trigger auto-wakeup on incoming 1:1 Direct Messages (DMs) without needing @me.',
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
    description: 'Only trigger auto-wakeup in starred/watched channels (ignored in active-pane mode).',
  },
  {
    key: 'wakeup.activeChannelOnly',
    type: 'boolean',
    default: true,
    env: 'SLACK_WAKEUP_ACTIVE_ONLY',
    secret: false,
    editableByModel: true,
    description: 'Only trigger auto-wakeup when the right side panel currently has that channel selected.',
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
    type: 'secret(xoxp-)',
    default: '',
    env: 'SLACK_USER_TOKEN',
    secret: true,
    editableByModel: false,
    description: 'Primary Slack User OAuth Token (xoxp-) for logged-in user reads/writes and user_events real-time Socket Mode push (with xapp-).',
  },
  {
    key: 'botToken',
    type: 'secret(xoxb-)',
    default: '',
    env: 'SLACK_BOT_TOKEN',
    secret: true,
    editableByModel: false,
    description: 'Optional Slack Bot User OAuth Token (xoxb-) — unnecessary in pure user-identity Socket Mode (xoxp- + xapp- + user_events).',
  },
  {
    key: 'appToken',
    type: 'secret(xapp-)',
    default: '',
    env: 'SLACK_APP_TOKEN',
    secret: true,
    editableByModel: false,
    description: 'Slack App-Level Token (xapp-, connections:write) for real-time Socket Mode WebSocket push (supports pure user_events with xoxp-).',
  },
  {
    key: 'oauthClientId',
    type: 'string',
    default: '',
    env: 'SLACK_OAUTH_CLIENT_ID',
    secret: false,
    editableByModel: false,
    description: 'Slack App Client ID used for guided local browser OAuth 2.0 user sign-in.',
  },
  {
    key: 'oauthClientSecret',
    type: 'secret',
    default: '',
    env: 'SLACK_OAUTH_CLIENT_SECRET',
    secret: true,
    editableByModel: false,
    description: 'Slack App Client Secret for local OAuth code exchange (never exposed to the model).',
  },
  {
    key: 'oauthPort',
    type: 'integer(1024..65535)',
    default: 29481,
    env: 'SLACK_OAUTH_PORT',
    secret: false,
    editableByModel: false,
    description: 'Localhost loopback HTTP callback port for Slack OAuth 2.0 redirect.',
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
  const envBot = process.env.SLACK_BOT_TOKEN?.trim();
  const envApp = process.env.SLACK_APP_TOKEN?.trim();
  const envClientId = process.env.SLACK_OAUTH_CLIENT_ID?.trim();
  const envClientSecret = process.env.SLACK_OAUTH_CLIENT_SECRET?.trim();
  const envOauthPort = process.env.SLACK_OAUTH_PORT?.trim();

  const envDemoMode = parseEnvBool(process.env.SLACK_DEMO_MODE);
  const envSendAs = process.env.SLACK_SEND_AS?.trim();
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

  let demoMode = stored.demoMode;
  if (envDemoMode !== undefined) {
    demoMode = envDemoMode;
  } else if ((envUser || envBot || envApp) && !fs.existsSync(getConfigPath())) {
    demoMode = false;
  }

  return normalizeConfig({
    ...stored,
    userToken: envUser || stored.userToken,
    botToken: envBot || stored.botToken,
    appToken: envApp || stored.appToken,
    oauthClientId: envClientId || stored.oauthClientId,
    oauthClientSecret: envClientSecret || stored.oauthClientSecret,
    oauthPort: envOauthPort !== undefined && envOauthPort !== '' ? Number(envOauthPort) : stored.oauthPort,
    teamName: stored.teamName,
    demoMode,
    sendAs: envSendAs || stored.sendAs,
    pollIntervalSec: envPollInterval !== undefined && envPollInterval !== '' ? Number(envPollInterval) : stored.pollIntervalSec,
    wakeup: {
      ...stored.wakeup,
      enabled: envWakeEnabled !== undefined ? envWakeEnabled : stored.wakeup.enabled,
      mode: envWakeMode || stored.wakeup.mode,
      targetConversationId: envWakeConvId !== undefined ? envWakeConvId : stored.wakeup.targetConversationId,
      triggerOnSelfMention: envWakeSelfMention !== undefined ? envWakeSelfMention : stored.wakeup.triggerOnSelfMention,
      triggerOnDirectMessage: envWakeDm !== undefined ? envWakeDm : stored.wakeup.triggerOnDirectMessage,
      triggerOnAllMessages: envWakeAll !== undefined ? envWakeAll : stored.wakeup.triggerOnAllMessages,
      triggerKeywords: envWakeKeywords !== undefined ? envWakeKeywords : stored.wakeup.triggerKeywords,
      watchedChannelsOnly: envWakeWatchedOnly !== undefined ? envWakeWatchedOnly : stored.wakeup.watchedChannelsOnly,
      activeChannelOnly: envWakeActiveOnly !== undefined ? envWakeActiveOnly : stored.wakeup.activeChannelOnly,
      cooldownSec: envWakeCooldown !== undefined && envWakeCooldown !== '' ? Number(envWakeCooldown) : stored.wakeup.cooldownSec,
    },
  });
}

export function saveConfig(patch) {
  const dataDir = getDataDir();
  const cfgPath = getConfigPath();
  const current = loadStoredConfig();
  const p = patch && typeof patch === 'object' ? patch : {};

  let nextUserToken = current.userToken;
  if (p.clearUserToken === true) nextUserToken = '';
  else if (typeof p.userToken === 'string' && p.userToken.trim()) nextUserToken = p.userToken.trim();

  let nextBotToken = current.botToken;
  if (p.clearBotToken === true) nextBotToken = '';
  else if (typeof p.botToken === 'string' && p.botToken.trim()) nextBotToken = p.botToken.trim();

  let nextAppToken = current.appToken;
  if (p.clearAppToken === true) nextAppToken = '';
  else if (typeof p.appToken === 'string' && p.appToken.trim()) nextAppToken = p.appToken.trim();

  let nextOauthClientId = current.oauthClientId;
  if (typeof p.oauthClientId === 'string') nextOauthClientId = p.oauthClientId.trim();

  let nextOauthClientSecret = current.oauthClientSecret;
  if (p.clearOauthClientSecret === true) nextOauthClientSecret = '';
  else if (typeof p.oauthClientSecret === 'string' && p.oauthClientSecret.trim()) {
    nextOauthClientSecret = p.oauthClientSecret.trim();
  }

  const nextTeamName = typeof p.teamName === 'string' ? p.teamName.trim() : current.teamName;

  const tokensAddedNow = Boolean(
    (typeof p.userToken === 'string' && p.userToken.trim()) ||
      (typeof p.botToken === 'string' && p.botToken.trim()) ||
      (typeof p.appToken === 'string' && p.appToken.trim())
  );

  let nextDemoMode = current.demoMode;
  if (typeof p.demoMode === 'boolean') {
    nextDemoMode = p.demoMode;
  } else if (tokensAddedNow && current.demoMode) {
    nextDemoMode = false;
  }

  const next = normalizeConfig({
    ...current,
    userToken: nextUserToken,
    botToken: nextBotToken,
    appToken: nextAppToken,
    oauthClientId: nextOauthClientId,
    oauthClientSecret: nextOauthClientSecret,
    oauthPort: p.oauthPort ?? current.oauthPort,
    teamName: nextTeamName,
    sendAs: p.sendAs ?? current.sendAs,
    demoMode: nextDemoMode,
    pollIntervalSec: p.pollIntervalSec ?? current.pollIntervalSec,
    wakeup: {
      ...current.wakeup,
      ...(p.wakeup && typeof p.wakeup === 'object' ? p.wakeup : {}),
    },
  });

  const tmpPath = path.join(dataDir, `.config.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, cfgPath);
  fs.chmodSync(cfgPath, 0o600);

  return loadConfig();
}

export function maskToken(token) {
  if (!token || typeof token !== 'string') return '';
  const trimmed = token.trim();
  if (trimmed.length <= 10) return '••••';
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}

export function getSafeConfigSummary(cfg = loadConfig()) {
  return {
    hasUserToken: Boolean(cfg.userToken),
    hasBotToken: Boolean(cfg.botToken),
    hasAppToken: Boolean(cfg.appToken),
    userTokenMasked: maskToken(cfg.userToken),
    botTokenMasked: maskToken(cfg.botToken),
    appTokenMasked: maskToken(cfg.appToken),
    oauthClientId: cfg.oauthClientId,
    hasOauthClientId: Boolean(cfg.oauthClientId),
    hasOauthClientSecret: Boolean(cfg.oauthClientSecret),
    oauthClientSecretMasked: maskToken(cfg.oauthClientSecret),
    oauthPort: cfg.oauthPort,
    oauthRedirectUri: `http://localhost:${cfg.oauthPort}/oauth/callback`,
    teamName: cfg.teamName,
    sendAs: cfg.sendAs,
    demoMode: cfg.demoMode,
    pollIntervalSec: cfg.pollIntervalSec,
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
