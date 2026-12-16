import crypto from 'node:crypto';
import http from 'node:http';
import {
  getIdentityById,
  loadConfig,
  saveAppFactoryConfig,
  upsertIdentityConfig,
} from './config.mjs';

export const PUBLIC_SLACK_CLIENT_ID = '12783570504215.12800166108594';
export const PUBLIC_OAUTH_REDIRECT_URI = 'https://yuec.github.io/slack-sidebar/oauth-callback.html';

export const USER_OAUTH_SCOPES = [
  'channels:history',
  'channels:read',
  'chat:write',
  'files:read',
  'files:write',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'mpim:history',
  'mpim:read',
  'search:read',
  'users:read',
];

// channels:manage and groups:write let a Bot leave a public or a private
// channel (conversations.leave).
export const BOT_OAUTH_SCOPES = [
  'channels:history',
  'channels:join',
  'channels:manage',
  'channels:read',
  'chat:write',
  'files:read',
  'files:write',
  'groups:history',
  'groups:read',
  'groups:write',
  'users:read',
];

const DEFAULT_OAUTH_PORT = 29481;
const OAUTH_REFRESH_LOCK_KEY = 'oauth_refresh_lock';
const APP_FACTORY_REFRESH_LOCK_KEY = 'app_factory_refresh_lock';
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_revoked',
  'account_inactive',
  'invalid_auth',
]);

// Slack no longer takes the token: a refresh or a new one has to replace it.
export function isDeadTokenError(err) {
  return err?.slackError === 'token_expired' || TERMINAL_REFRESH_ERRORS.has(err?.slackError);
}

// fetch throws a TypeError when the connection breaks before an answer came.
function isConnectionError(err) {
  return err instanceof TypeError;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getOAuthClientConfig() {
  return {
    clientId: process.env.SLACK_OAUTH_CLIENT_ID?.trim() || PUBLIC_SLACK_CLIENT_ID,
    redirectUri: process.env.SLACK_OAUTH_REDIRECT_URI?.trim() || PUBLIC_OAUTH_REDIRECT_URI,
  };
}

const BOT_DISPLAY_NAME_PRESET_MAP = new Map([
  ['主控', 'Lead'],
  ['需求', 'PM'],
  ['产品', 'PM'],
  ['产品经理', 'PM'],
  ['开发', 'Coder'],
  ['编码', 'Coder'],
  ['研发', 'Coder'],
  ['测试', 'QA'],
  ['运维', 'Ops'],
  ['审查', 'Reviewer'],
]);

const RESERVED_BOT_USERNAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);

export function validateNewBotEnglishName(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { ok: false, name: '', error: '请输入 Bot 英文名称（例如 PM、Lead、Coder）。' };
  }
  if (trimmed.length < 2 || trimmed.length > 35) {
    return { ok: false, name: trimmed, error: 'Bot 名称长度需在 2 到 35 个字符之间。' };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*[A-Za-z0-9]$/.test(trimmed)) {
    return {
      ok: false,
      name: trimmed,
      error: '仅支持英文字母、数字、空格、-、_ 和 .，且首尾必须为字母或数字。',
    };
  }
  if (!/[A-Za-z]/.test(trimmed)) {
    return { ok: false, name: trimmed, error: 'Bot 名称至少包含 1 个英文字母。' };
  }
  const normalizedHandle = trimmed.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (RESERVED_BOT_USERNAMES.has(normalizedHandle) || RESERVED_BOT_USERNAMES.has(compact)) {
    return { ok: false, name: trimmed, error: `「${trimmed}」为 Slack 保留名称，请更换英文名。` };
  }
  return { ok: true, name: trimmed, error: '' };
}

export function sanitizeBotDisplayName(raw) {
  const trimmed = String(raw || '').trim();
  let candidate = BOT_DISPLAY_NAME_PRESET_MAP.get(trimmed) || trimmed;
  candidate = candidate
    .replace(/[^A-Za-z0-9 _.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[ ._-]+|[ ._-]+$/g, '');
  const handleChars = candidate.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!handleChars) {
    const suffix = crypto
      .createHash('sha256')
      .update(trimmed || 'agent')
      .digest('hex')
      .slice(0, 6);
    return `agent-${suffix}`;
  }
  const normalizedHandle = candidate.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (RESERVED_BOT_USERNAMES.has(normalizedHandle) || RESERVED_BOT_USERNAMES.has(handleChars)) {
    candidate = `${candidate}-bot`;
  }
  return candidate.slice(0, 80);
}

const DEFAULT_BOT_NAME = 'Sidebar Agent';
const DEFAULT_BOT_DESCRIPTION = 'Lets an AI agent read and reply in this workspace';

export function buildBotManifest({
  name = DEFAULT_BOT_NAME,
  displayName,
  description = DEFAULT_BOT_DESCRIPTION,
  redirectUri,
  includeOAuthRedirect = true,
} = {}) {
  const cleanName = String(name || DEFAULT_BOT_NAME).trim().slice(0, 35) || DEFAULT_BOT_NAME;
  const cleanDisplayName = sanitizeBotDisplayName(displayName || cleanName);
  const cleanDesc =
    String(description || DEFAULT_BOT_DESCRIPTION).trim().slice(0, 175) || DEFAULT_BOT_DESCRIPTION;
  const cleanRedirect = String(redirectUri || getOAuthClientConfig().redirectUri).trim();

  const oauthConfig = {
    ...(includeOAuthRedirect && cleanRedirect ? { redirect_urls: [cleanRedirect] } : {}),
    scopes: {
      bot: [...BOT_OAUTH_SCOPES],
    },
  };

  return {
    display_information: {
      name: cleanName,
      description: cleanDesc,
      background_color: '#4A154B',
    },
    features: {
      bot_user: {
        display_name: cleanDisplayName,
        always_online: true,
      },
    },
    oauth_config: oauthConfig,
    settings: {
      interactivity: {
        is_enabled: false,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

export function formatBotManifestYaml(opts = {}) {
  const m = buildBotManifest(opts);
  const lines = [
    'display_information:',
    `  name: ${JSON.stringify(m.display_information.name)}`,
    `  description: ${JSON.stringify(m.display_information.description)}`,
    `  background_color: ${JSON.stringify(m.display_information.background_color)}`,
    'features:',
    '  bot_user:',
    `    display_name: ${JSON.stringify(m.features.bot_user.display_name)}`,
    `    always_online: ${m.features.bot_user.always_online}`,
    'oauth_config:',
  ];
  if (Array.isArray(m.oauth_config.redirect_urls) && m.oauth_config.redirect_urls.length > 0) {
    lines.push('  redirect_urls:');
    for (const url of m.oauth_config.redirect_urls) {
      lines.push(`    - ${JSON.stringify(url)}`);
    }
  }
  lines.push('  scopes:', '    bot:');
  for (const sc of m.oauth_config.scopes.bot) {
    lines.push(`      - ${JSON.stringify(sc)}`);
  }
  lines.push(
    'settings:',
    '  interactivity:',
    `    is_enabled: ${m.settings.interactivity.is_enabled}`,
    `  org_deploy_enabled: ${m.settings.org_deploy_enabled}`,
    `  socket_mode_enabled: ${m.settings.socket_mode_enabled}`,
    `  token_rotation_enabled: ${m.settings.token_rotation_enabled}`,
    ''
  );
  return lines.join('\n');
}

export function buildCreateBotAppUrl(opts = {}) {
  const manifest = buildBotManifest(opts);
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

export function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export function buildSlackAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod = 'S256',
  userScopes,
  botScopes = [],
}) {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', String(clientId || '').trim());
  const cleanBotScopes = Array.isArray(botScopes)
    ? botScopes.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const hasExplicitUserScopes = Array.isArray(userScopes);
  const cleanUserScopes = hasExplicitUserScopes
    ? userScopes.map((s) => String(s).trim()).filter(Boolean)
    : cleanBotScopes.length > 0
      ? []
      : USER_OAUTH_SCOPES;

  if (cleanBotScopes.length > 0) {
    url.searchParams.set('scope', cleanBotScopes.join(','));
  }
  if (cleanUserScopes.length > 0) {
    url.searchParams.set('user_scope', cleanUserScopes.join(','));
  }
  url.searchParams.set('redirect_uri', String(redirectUri || ''));
  url.searchParams.set('state', String(state || ''));
  if (codeChallenge) {
    url.searchParams.set('code_challenge', String(codeChallenge));
    url.searchParams.set('code_challenge_method', String(codeChallengeMethod || 'S256'));
  }
  return url.toString();
}

async function exchangeSlackOAuthCode({
  clientId,
  clientSecret = '',
  code,
  codeVerifier = '',
  redirectUri,
  kind = 'user',
  fetchFn = fetch,
}) {
  const body = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    code: String(code || '').trim(),
    redirect_uri: String(redirectUri || ''),
  });
  if (String(clientSecret || '').trim()) {
    body.set('client_secret', String(clientSecret).trim());
  }
  if (String(codeVerifier || '').trim()) {
    body.set('code_verifier', String(codeVerifier).trim());
  }

  const res = await fetchFn('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const err = new Error(`Slack OAuth HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  if (!data?.ok) {
    const err = new Error(`Slack OAuth error: ${data?.error || 'unknown_error'}`);
    err.slackError = data?.error || 'unknown_error';
    throw err;
  }

  const refreshToken = String(data?.authed_user?.refresh_token || data?.refresh_token || '').trim();
  const rawExpires = Number(data?.authed_user?.expires_in || data?.expires_in || 0);
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.round(rawExpires) : 0;
  const tokenExpiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;
  const teamId = String(data?.team?.id || '').trim();
  const teamName = String(data?.team?.name || '').trim();

  if (kind === 'bot') {
    const accessToken = String(data?.access_token || '').trim();
    if (!accessToken) {
      throw new Error('Slack 未返回机器人访问令牌 (access_token)，请确认已配置 Bot Scopes。');
    }
    const botUserId = String(data?.bot_user_id || data?.authed_user?.id || '').trim();
    return {
      kind: 'bot',
      accessToken,
      refreshToken,
      expiresIn,
      tokenExpiresAt,
      botUserId,
      userId: botUserId,
      appId: String(data?.app_id || '').trim(),
      teamId,
      teamName,
      scope: String(data?.scope || '').trim(),
    };
  }

  const userToken = String(data?.authed_user?.access_token || data?.access_token || '').trim();
  if (!userToken) {
    throw new Error('Slack 未返回用户身份令牌 (authed_user.access_token)，请确认应用已开启 User Scopes。');
  }

  return {
    kind: 'user',
    accessToken: userToken,
    refreshToken,
    expiresIn,
    tokenExpiresAt,
    userId: String(data?.authed_user?.id || '').trim(),
    teamId,
    teamName,
    scope: String(data?.authed_user?.scope || data?.scope || '').trim(),
  };
}

export async function refreshSlackOAuthToken({
  clientId,
  clientSecret = '',
  refreshToken,
  fetchFn = fetch,
} = {}) {
  const cleanClientId = String(clientId || getOAuthClientConfig().clientId).trim();
  const cleanSecret = String(clientSecret || '').trim();
  const cleanRefresh = String(refreshToken || '').trim();
  if (!cleanClientId || !cleanRefresh) {
    throw new Error('Missing clientId or refreshToken for Slack token refresh');
  }

  const body = new URLSearchParams({
    client_id: cleanClientId,
    grant_type: 'refresh_token',
    refresh_token: cleanRefresh,
  });
  if (cleanSecret) {
    body.set('client_secret', cleanSecret);
  }

  const res = await fetchFn('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const err = new Error(`Slack OAuth refresh HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  if (!data?.ok) {
    const err = new Error(`Slack OAuth refresh error: ${data?.error || 'unknown_error'}`);
    err.slackError = data?.error || 'unknown_error';
    throw err;
  }

  const accessToken = String(data?.authed_user?.access_token || data?.access_token || '').trim();
  if (!accessToken) {
    throw new Error('Slack refresh did not return a new access_token');
  }

  const nextRefresh = String(
    data?.authed_user?.refresh_token || data?.refresh_token || cleanRefresh
  ).trim();
  const rawExpires = Number(data?.authed_user?.expires_in || data?.expires_in || 0);
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.round(rawExpires) : 0;
  const tokenExpiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;

  return {
    accessToken,
    refreshToken: nextRefresh,
    expiresIn,
    tokenExpiresAt,
  };
}

export async function rotateSlackConfigToken({ refreshToken, fetchFn = fetch } = {}) {
  const cleanRefresh = String(refreshToken || '').trim();
  if (!cleanRefresh) {
    throw new Error('Missing Slack App Configuration Refresh Token (xoxe-1-)');
  }
  const body = new URLSearchParams({
    refresh_token: cleanRefresh,
  });
  const res = await fetchFn('https://slack.com/api/tooling.tokens.rotate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const err = new Error(`Slack tooling.tokens.rotate HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  if (!data?.ok) {
    const err = new Error(`Slack tooling.tokens.rotate error: ${data?.error || 'unknown_error'}`);
    err.slackError = data?.error || 'unknown_error';
    throw err;
  }

  const configToken = String(data?.token || '').trim();
  const nextRefresh = String(data?.refresh_token || cleanRefresh).trim();
  if (!configToken) {
    throw new Error('Slack tooling.tokens.rotate did not return a token');
  }
  const expSec = Number(data?.exp || 0);
  const expiresAt =
    Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : Date.now() + 12 * 3600 * 1000;

  return {
    configToken,
    configRefreshToken: nextRefresh,
    expiresAt,
    teamId: String(data?.team_id || '').trim(),
    userId: String(data?.user_id || '').trim(),
  };
}

export async function ensureFreshConfigToken(
  db,
  { force = false, bufferMs = 15 * 60 * 1000, fetchFn = fetch } = {}
) {
  const cfg = loadConfig();
  const factory = cfg.appFactory || {};
  if (!factory.configRefreshToken) {
    if (!force && factory.configToken) {
      return factory;
    }
    throw new Error('Slack App Configuration Refresh Token 未配置，无法刷新配置凭证。');
  }
  if (!force && factory.configToken && (!factory.expiresAt || Date.now() + bufferMs < factory.expiresAt)) {
    return factory;
  }

  const hasLockApi = Boolean(db && typeof db.tryAcquireLock === 'function' && typeof db.releaseLock === 'function');
  const ownerId = `${process.pid}-${crypto.randomUUID()}`;
  let acquired = !hasLockApi;

  if (hasLockApi) {
    acquired = db.tryAcquireLock(APP_FACTORY_REFRESH_LOCK_KEY, ownerId, 15000);
    if (!acquired) {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        await sleep(250);
        const reloaded = loadConfig().appFactory || {};
        if (
          reloaded.configRefreshToken !== factory.configRefreshToken ||
          reloaded.configToken !== factory.configToken
        ) {
          return reloaded;
        }
        if (db.tryAcquireLock(APP_FACTORY_REFRESH_LOCK_KEY, ownerId, 15000)) {
          acquired = true;
          break;
        }
      }
      if (!acquired) {
        return loadConfig().appFactory;
      }
    }
  }

  try {
    const latest = loadConfig().appFactory || {};
    if (!latest.configRefreshToken) {
      if (!force && latest.configToken) return latest;
      throw new Error('Slack App Configuration Refresh Token 未配置，无法刷新配置凭证。');
    }
    if (
      (latest.configRefreshToken !== factory.configRefreshToken ||
        latest.configToken !== factory.configToken) &&
      (!force && latest.configToken && (!latest.expiresAt || Date.now() + bufferMs < latest.expiresAt))
    ) {
      return latest;
    }
    if (!force && latest.configToken && (!latest.expiresAt || Date.now() + bufferMs < latest.expiresAt)) {
      return latest;
    }

    const rotated = await rotateSlackConfigToken({
      refreshToken: latest.configRefreshToken,
      fetchFn,
    });
    const savedCfg = saveAppFactoryConfig({
      configToken: rotated.configToken,
      configRefreshToken: rotated.configRefreshToken,
      expiresAt: rotated.expiresAt,
      teamId: rotated.teamId || latest.teamId,
      userId: rotated.userId || latest.userId,
    });
    if (db && typeof db.setKv === 'function') {
      db.setKv('factory_auth_notice', null);
    }
    return savedCfg.appFactory;
  } catch (err) {
    const code = err?.slackError || '';
    if (TERMINAL_REFRESH_ERRORS.has(code) && db && typeof db.setKv === 'function') {
      db.setKv('factory_auth_notice', {
        code,
        message: 'App Configuration Token 已失效，请重新填写 Refresh Token。',
        updatedAt: Date.now(),
      });
    }
    throw err;
  } finally {
    if (hasLockApi && acquired) {
      try {
        db.releaseLock(APP_FACTORY_REFRESH_LOCK_KEY, ownerId);
      } catch {
        // ignore
      }
    }
  }
}

// Calls an app configuration method with the saved configuration token. Slack can
// end a token before it expires, for example when a new one is generated, so a
// refused token is refreshed once.
// A broken connection is tried again too, except when creating an app: Slack may
// have made it already, and a second one would be left over.
export async function configTokenCall(db, method, body, { fetchFn = fetch } = {}) {
  const post = async (configToken, triesLeft) => {
    try {
      return await fetchFn(`https://slack.com/api/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${configToken}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });
    } catch (err) {
      if (triesLeft <= 1 || !isConnectionError(err)) throw err;
      await sleep(300);
      return post(configToken, triesLeft - 1);
    }
  };
  const call = async ({ configToken }) => {
    const res = await post(configToken, method === 'apps.manifest.create' ? 1 : 3);
    if (!res.ok) {
      const err = new Error(`Slack ${method} HTTP ${res.status}`);
      err.status = res.status;
      if (res.status === 429) err.slackError = 'ratelimited';
      throw err;
    }
    const data = await res.json();
    if (data?.ok) return data;
    const details = Array.isArray(data?.errors)
      ? data.errors.map((e) => e?.message || JSON.stringify(e)).filter(Boolean).join('; ')
      : '';
    const err = new Error(
      `Slack ${method} error: ${data?.error || 'unknown_error'}${details ? ` (${details})` : ''}`
    );
    err.slackError = data?.error || 'unknown_error';
    throw err;
  };

  const factory = await ensureFreshConfigToken(db, { fetchFn });
  try {
    return await call(factory);
  } catch (err) {
    if (!isDeadTokenError(err) || !factory.configRefreshToken) throw err;
    return call(await ensureFreshConfigToken(db, { force: true, fetchFn }));
  }
}

// Adds the BOT_OAUTH_SCOPES that a Bot app's manifest lacks and keeps the rest
// of it. call(method, body) asks Slack with a token that may change the app.
export async function addMissingBotScopes(call, appId) {
  const { manifest } = await call('apps.manifest.export', { app_id: appId });
  const have = manifest?.oauth_config?.scopes?.bot;
  if (!Array.isArray(have)) throw new Error('Slack app manifest lists no Bot scopes');
  const missing = BOT_OAUTH_SCOPES.filter((s) => !have.includes(s));
  if (missing.length === 0) return;
  manifest.oauth_config.scopes.bot = [...have, ...missing];
  await call('apps.manifest.update', { app_id: appId, manifest: JSON.stringify(manifest) });
}

// The same through the factory's configuration token. Throws when it cannot
// change the app.
export function addBotAppScopes(db, appId, { fetchFn = fetch } = {}) {
  return addMissingBotScopes((method, body) => configTokenCall(db, method, body, { fetchFn }), appId);
}

// A Bot app the factory made before a scope joined BOT_OAUTH_SCOPES lacks it
// in its manifest, and authorizing it again grants only what the manifest
// holds. Adds the missing scopes, then answers the Bot scopes to request: all
// of them, or, when the factory cannot change the app, the list such a Bot was
// made with, so authorizing it still works. problem then says why, for the
// person. Throws when Slack is only busy or out of reach: the person tries again
// instead of authorizing for nothing.
const SCOPES_ADDED_LATER = ['files:read', 'files:write', 'channels:manage', 'groups:write'];

export async function ensureBotAppScopes(db, appId, { fetchFn = fetch } = {}) {
  const earlier = BOT_OAUTH_SCOPES.filter((s) => !SCOPES_ADDED_LATER.includes(s));
  if (!appId) return { scopes: earlier, problem: '插件不知道它是哪个 Slack 应用。' };
  const { configToken, configRefreshToken } = loadConfig().appFactory;
  if (!configToken && !configRefreshToken) {
    return { scopes: earlier, problem: '插件没有 Slack 配置令牌，改不了它的应用。' };
  }
  try {
    await addBotAppScopes(db, appId, { fetchFn });
    return { scopes: [...BOT_OAUTH_SCOPES], problem: '' };
  } catch (err) {
    if (err?.slackError === 'ratelimited') {
      throw new Error('Slack 限制了修改应用的频率，请过一分钟再点「重新授权」。');
    }
    if (isConnectionError(err) || err?.name === 'TimeoutError') {
      throw new Error('连接 Slack 时断开了，新权限还没有加上。请再点一次「重新授权」。');
    }
    const problem = isDeadTokenError(err)
      ? '保存的 Slack 配置令牌已失效。'
      : `Slack 不让插件改它的应用（${err?.slackError || err?.message || '未知错误'}）。`;
    return { scopes: earlier, problem };
  }
}

// Creates a Slack app with the configuration token. It still has to be installed.
export async function createSlackApp(db, manifest, { fetchFn = fetch } = {}) {
  const data = await configTokenCall(
    db,
    'apps.manifest.create',
    { manifest: JSON.stringify(manifest) },
    { fetchFn }
  );
  const appId = String(data?.app_id || '').trim();
  const clientId = String(data?.credentials?.client_id || '').trim();
  const clientSecret = String(data?.credentials?.client_secret || '').trim();
  if (!appId || !clientId || !clientSecret) {
    throw new Error('Slack apps.manifest.create 未返回完整的 app_id / client_id / client_secret');
  }
  return {
    appId,
    clientId,
    clientSecret,
    oauthAuthorizeUrl: String(data?.oauth_authorize_url || '').trim(),
    manifest,
  };
}

export async function createSlackBotAppFromManifest(
  db,
  { name, displayName, description, redirectUri, fetchFn = fetch } = {}
) {
  const manifest = buildBotManifest({
    name,
    displayName,
    description,
    redirectUri,
    includeOAuthRedirect: true,
  });
  return createSlackApp(db, manifest, { fetchFn });
}

export async function ensureFreshIdentityToken(
  db,
  identityId,
  { force = false, bufferMs = 15 * 60 * 1000, fetchFn = fetch } = {}
) {
  const cfg = loadConfig();
  const identity = getIdentityById(cfg, identityId);
  if (!identity || !identity.accessToken || !identity.refreshToken) {
    return identity;
  }
  if (!force && (!identity.tokenExpiresAt || Date.now() + bufferMs < identity.tokenExpiresAt)) {
    return identity;
  }

  const lockKey = `${OAUTH_REFRESH_LOCK_KEY}:${identity.id}`;
  const hasLockApi = Boolean(db && typeof db.tryAcquireLock === 'function' && typeof db.releaseLock === 'function');
  const ownerId = `${process.pid}-${crypto.randomUUID()}`;
  let acquired = !hasLockApi;

  if (hasLockApi) {
    acquired = db.tryAcquireLock(lockKey, ownerId, 15000);
    if (!acquired) {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        await sleep(250);
        const reloaded = getIdentityById(loadConfig(), identity.id);
        if (
          reloaded &&
          (reloaded.refreshToken !== identity.refreshToken ||
            reloaded.accessToken !== identity.accessToken)
        ) {
          return reloaded;
        }
        if (db.tryAcquireLock(lockKey, ownerId, 15000)) {
          acquired = true;
          break;
        }
      }
      if (!acquired) {
        return getIdentityById(loadConfig(), identity.id);
      }
    }
  }

  try {
    const latest = getIdentityById(loadConfig(), identity.id);
    if (!latest || !latest.accessToken || !latest.refreshToken) {
      return latest;
    }
    if (latest.refreshToken !== identity.refreshToken || latest.accessToken !== identity.accessToken) {
      if (!force && (!latest.tokenExpiresAt || Date.now() + bufferMs < latest.tokenExpiresAt)) {
        return latest;
      }
    }
    if (!force && (!latest.tokenExpiresAt || Date.now() + bufferMs < latest.tokenExpiresAt)) {
      return latest;
    }

    const rotated = await refreshSlackOAuthToken({
      clientId: latest.clientId || getOAuthClientConfig().clientId,
      clientSecret: latest.clientSecret || '',
      refreshToken: latest.refreshToken,
      fetchFn,
    });

    const { identity: savedIdentity } = upsertIdentityConfig({
      id: latest.id,
      accessToken: rotated.accessToken,
      refreshToken: rotated.refreshToken,
      tokenExpiresAt: rotated.tokenExpiresAt,
    });
    if (db && typeof db.setKv === 'function') {
      db.setKv(`identity_auth_notice:${latest.id}`, null);
    }
    return savedIdentity;
  } catch (err) {
    const code = err?.slackError || '';
    if (TERMINAL_REFRESH_ERRORS.has(code) && db && typeof db.setKv === 'function') {
      const notice = {
        code,
        message: `身份「${identity.name}」的 Slack 登录凭证已失效，请重新授权。`,
        updatedAt: Date.now(),
      };
      db.setKv(`identity_auth_notice:${identity.id}`, notice);
    }
    throw err;
  } finally {
    if (hasLockApi && acquired) {
      try {
        db.releaseLock(lockKey, ownerId);
      } catch {
        // ignore lock cleanup error
      }
    }
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackHtml({ ok, title, detail }) {
  const accent = ok ? '#16a34a' : '#dc2626';
  const badge = ok ? '✓' : '✕';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} - Slack Sidebar</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #f6f7f9;
      color: #181a1f;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      max-width: 420px;
      margin: 20px;
      padding: 28px 26px;
      border-radius: 14px;
      background: #ffffff;
      border: 1px solid #e2e5ec;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
      text-align: center;
    }
    .icon {
      width: 48px;
      height: 48px;
      margin: 0 auto 14px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      font-weight: 700;
      color: #ffffff;
      background: ${accent};
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 700;
    }
    p {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.55;
      color: #525866;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${badge}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

function timingSafeEqualStr(a, b) {
  const aBuf = Buffer.from(String(a || ''), 'utf8');
  const bBuf = Buffer.from(String(b || ''), 'utf8');
  if (aBuf.length === 0 || aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export function createOAuthSessionManager({ onAuthorized } = {}) {
  let session = {
    status: 'idle', // 'idle' | 'waiting' | 'exchanging' | 'succeeded' | 'failed' | 'expired' | 'cancelled'
    kind: 'user',
    paneId: '',
    requestedName: '',
    appId: '',
    authorizeUrl: '',
    redirectUri: '',
    localCallbackUrl: '',
    port: 0,
    error: '',
    note: '',
    account: null,
    expiresAt: 0,
    updatedAt: 0,
  };
  let expectedState = '';
  let activeServers = [];
  let expireTimer = null;
  let sessionGen = 0;

  function clearTimer() {
    if (expireTimer) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
  }

  function closeServers() {
    clearTimer();
    const toClose = activeServers;
    activeServers = [];
    for (const s of toClose) {
      try {
        s.closeAllConnections?.();
        s.close();
      } catch {
        // ignore close error
      }
    }
  }

  function getStatus() {
    return {
      status: session.status,
      kind: session.kind,
      paneId: session.paneId,
      requestedName: session.requestedName,
      appId: session.appId,
      authorizeUrl: session.authorizeUrl,
      redirectUri: session.redirectUri,
      localCallbackUrl: session.localCallbackUrl,
      port: session.port,
      error: session.error,
      note: session.note,
      account: session.account ? { ...session.account } : null,
      expiresAt: session.expiresAt,
      updatedAt: session.updatedAt,
    };
  }

  function cancel() {
    sessionGen += 1;
    expectedState = '';
    closeServers();
    if (session.status === 'waiting' || session.status === 'exchanging') {
      session = {
        ...session,
        status: 'cancelled',
        error: '',
        updatedAt: Date.now(),
      };
    }
    return getStatus();
  }

  async function start({
    kind = 'user',
    clientId,
    clientSecret = '',
    botScopes = BOT_OAUTH_SCOPES,
    userScopes = USER_OAUTH_SCOPES,
    redirectUri,
    preferredPort = DEFAULT_OAUTH_PORT,
    timeoutMs = 5 * 60 * 1000,
    paneId = '',
    requestedName = '',
    appId = '',
    existingIdentityId = '',
    note = '',
    fetchFn = fetch,
  } = {}) {
    const normalizedKind = kind === 'bot' ? 'bot' : 'user';
    const defaults = getOAuthClientConfig();
    const cleanClientId = String(clientId ?? defaults.clientId).trim();
    const cleanClientSecret = String(clientSecret || '').trim();
    const cleanPaneId = String(paneId || '').trim();
    const cleanRequestedName = String(requestedName || '').trim();
    const cleanAppId = String(appId || '').trim();
    const cleanExistingId = String(existingIdentityId || '').trim();
    if (!cleanClientId) {
      throw new Error('Slack 客户端 Client ID 未配置。');
    }

    closeServers();
    const gen = ++sessionGen;
    // PKCE stands in for the client secret of a public client.
    const pkce = cleanClientSecret ? null : generatePkcePair();
    let completed = false;
    let boundRedirectUri = '';

    const requestHandler = async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/oauth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }

        const incomingState = reqUrl.searchParams.get('state') || '';
        if (gen !== sessionGen || !timingSafeEqualStr(incomingState, expectedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '安全校验失败',
              detail: 'OAuth state 不匹配或会话已失效，请返回 Slack 侧边栏 重新发起登录。',
            })
          );
          return;
        }

        const oauthErr = reqUrl.searchParams.get('error');
        if (oauthErr) {
          if (!completed && gen === sessionGen) {
            completed = true;
            session = {
              ...session,
              status: 'failed',
              error: `Slack 授权失败: ${oauthErr}`,
              updatedAt: Date.now(),
            };
          }
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: 'Slack 授权未完成',
              detail: `Slack 返回错误：${oauthErr}。请返回 Slack 侧边栏 重试。`,
            })
          );
          res.once('finish', () => closeServers());
          return;
        }

        const code = reqUrl.searchParams.get('code') || '';
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '缺少授权码',
              detail: '回调请求未携带有效的授权码，请返回 Slack 侧边栏 重试。',
            })
          );
          return;
        }

        if (completed) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: '授权已处理',
              detail: '你可以关闭此标签页并返回 Slack 侧边栏。',
            })
          );
          return;
        }

        completed = true;
        session = {
          ...session,
          status: 'exchanging',
          error: '',
          updatedAt: Date.now(),
        };

        try {
          const tokenData = await exchangeSlackOAuthCode({
            kind: normalizedKind,
            clientId: cleanClientId,
            clientSecret: cleanClientSecret,
            code,
            codeVerifier: pkce ? pkce.codeVerifier : '',
            redirectUri: boundRedirectUri,
            fetchFn,
          });
          if (gen !== sessionGen) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml({
                ok: false,
                title: '登录已取消',
                detail: '当前登录流程已被取消或替换，请返回 Slack 侧边栏 确认。',
              })
            );
            return;
          }

          const account = onAuthorized
            ? await onAuthorized({
                ...tokenData,
                kind: normalizedKind,
                clientId: cleanClientId,
                clientSecret: cleanClientSecret,
                appId: tokenData.appId || cleanAppId,
                requestedName: cleanRequestedName,
                paneId: cleanPaneId,
                existingIdentityId: cleanExistingId,
              })
            : {
                kind: normalizedKind,
                userId: tokenData.userId,
                userName: cleanRequestedName || tokenData.userId,
                teamName: tokenData.teamName,
              };

          if (gen !== sessionGen) return;
          session = {
            ...session,
            status: 'succeeded',
            error: '',
            account,
            updatedAt: Date.now(),
          };
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: normalizedKind === 'bot' ? 'Slack Bot 授权成功' : 'Slack 授权成功',
              detail:
                (account?.detail || '已保存身份凭证并绑定当前侧边栏，请返回 Slack 侧边栏（可关闭此页面）。') + note,
            })
          );
        } catch (err) {
          if (gen === sessionGen) {
            session = {
              ...session,
              status: 'failed',
              error: err?.message || String(err),
              updatedAt: Date.now(),
            };
          }
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '换取 Slack 凭证失败',
              detail: err?.message || '请返回 Slack 侧边栏 重新发起授权。',
            })
          );
        } finally {
          res.once('finish', () => closeServers());
          const fallbackClose = setTimeout(() => closeServers(), 150);
          fallbackClose.unref?.();
        }
      } catch {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Error');
        }
        closeServers();
      }
    };

    const desiredPort = Number.isFinite(Number(preferredPort)) ? Number(preferredPort) : DEFAULT_OAUTH_PORT;
    let primaryServer = http.createServer(requestHandler);
    try {
      await listenServer(primaryServer, desiredPort, '127.0.0.1');
    } catch (err) {
      try {
        primaryServer.close();
      } catch {
        // ignore
      }
      if (err?.code === 'EADDRINUSE' && desiredPort > 0) {
        primaryServer = http.createServer(requestHandler);
        try {
          await listenServer(primaryServer, 0, '127.0.0.1');
        } catch (fallbackErr) {
          try {
            primaryServer.close();
          } catch {
            // ignore
          }
          throw new Error(`启动本地 OAuth 回调服务失败: ${fallbackErr?.message || fallbackErr}`);
        }
      } else {
        throw new Error(`启动本地 OAuth 回调服务失败: ${err?.message || err}`);
      }
    }

    if (gen !== sessionGen) {
      primaryServer.close();
      throw new Error('本次授权已取消。');
    }
    activeServers.push(primaryServer);
    const actualPort = primaryServer.address()?.port || desiredPort;
    const localCallbackUrl = `http://127.0.0.1:${actualPort}/oauth/callback`;
    expectedState = `${crypto.randomBytes(24).toString('hex')}.${actualPort}`;

    if (actualPort > 0) {
      const ipv6Server = http.createServer(requestHandler);
      try {
        await listenServer(ipv6Server, actualPort, '::1');
        if (gen !== sessionGen) ipv6Server.close();
        else activeServers.push(ipv6Server);
      } catch {
        try {
          ipv6Server.close();
        } catch {
          // ignore
        }
      }
    }

    if (gen !== sessionGen) throw new Error('本次授权已取消。');
    boundRedirectUri =
      typeof redirectUri === 'string' && redirectUri.trim()
        ? redirectUri.trim()
        : Number(preferredPort) === 0 && !process.env.SLACK_OAUTH_REDIRECT_URI
          ? localCallbackUrl
          : defaults.redirectUri;

    const authorizeUrl = buildSlackAuthorizeUrl({
      clientId: cleanClientId,
      redirectUri: boundRedirectUri,
      state: expectedState,
      codeChallenge: pkce ? pkce.codeChallenge : '',
      codeChallengeMethod: pkce ? pkce.codeChallengeMethod : '',
      botScopes: normalizedKind === 'bot' ? botScopes : [],
      userScopes: normalizedKind === 'bot' ? [] : userScopes,
    });

    const now = Date.now();
    session = {
      status: 'waiting',
      kind: normalizedKind,
      paneId: cleanPaneId,
      requestedName: cleanRequestedName,
      appId: cleanAppId,
      authorizeUrl,
      redirectUri: boundRedirectUri,
      localCallbackUrl,
      port: actualPort,
      error: '',
      note,
      account: null,
      expiresAt: now + timeoutMs,
      updatedAt: now,
    };

    expireTimer = setTimeout(() => {
      if (gen === sessionGen && session.status === 'waiting') {
        session = {
          ...session,
          status: 'expired',
          error: 'Slack 登录超时（5 分钟未完成授权），请重新发起。',
          updatedAt: Date.now(),
        };
        closeServers();
      }
    }, timeoutMs);
    expireTimer.unref?.();

    return getStatus();
  }

  return {
    start,
    getStatus,
    cancel,
  };
}
