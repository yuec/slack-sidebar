import crypto from 'node:crypto';
import http from 'node:http';
import { loadConfig, saveConfig } from './config.mjs';

export const PUBLIC_SLACK_CLIENT_ID = '12783570504215.12800166108594';
export const PUBLIC_OAUTH_REDIRECT_URI = 'https://yuec.github.io/slack-sidebar/oauth-callback.html';

export const USER_OAUTH_SCOPES = [
  'channels:history',
  'channels:read',
  'chat:write',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'mpim:history',
  'mpim:read',
  'search:read',
  'users:read',
];

const DEFAULT_OAUTH_PORT = 29481;
const OAUTH_REFRESH_LOCK_KEY = 'oauth_refresh_lock';
const TERMINAL_REFRESH_ERRORS = new Set(['invalid_grant', 'token_revoked', 'account_inactive']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getOAuthClientConfig() {
  return {
    clientId: process.env.SLACK_OAUTH_CLIENT_ID?.trim() || PUBLIC_SLACK_CLIENT_ID,
    redirectUri: process.env.SLACK_OAUTH_REDIRECT_URI?.trim() || PUBLIC_OAUTH_REDIRECT_URI,
  };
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
  userScopes = USER_OAUTH_SCOPES,
}) {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', String(clientId || '').trim());
  url.searchParams.set('user_scope', Array.from(userScopes).join(','));
  url.searchParams.set('redirect_uri', String(redirectUri || ''));
  url.searchParams.set('state', String(state || ''));
  if (codeChallenge) {
    url.searchParams.set('code_challenge', String(codeChallenge));
    url.searchParams.set('code_challenge_method', String(codeChallengeMethod || 'S256'));
  }
  return url.toString();
}

export async function exchangeSlackOAuthCode({
  clientId,
  code,
  codeVerifier,
  redirectUri,
  fetchFn = fetch,
}) {
  const body = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    code: String(code || '').trim(),
    code_verifier: String(codeVerifier || '').trim(),
    redirect_uri: String(redirectUri || ''),
  });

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

  const userToken = String(data?.authed_user?.access_token || data?.access_token || '').trim();
  if (!userToken) {
    throw new Error('Slack 未返回用户身份令牌 (authed_user.access_token)，请确认应用已开启 User Scopes。');
  }

  const refreshToken = String(data?.authed_user?.refresh_token || data?.refresh_token || '').trim();
  const rawExpires = Number(data?.authed_user?.expires_in || data?.expires_in || 0);
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.round(rawExpires) : 0;
  const tokenExpiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;

  return {
    userToken,
    refreshToken,
    expiresIn,
    tokenExpiresAt,
    userId: String(data?.authed_user?.id || '').trim(),
    teamId: String(data?.team?.id || '').trim(),
    teamName: String(data?.team?.name || '').trim(),
    scope: String(data?.authed_user?.scope || data?.scope || '').trim(),
  };
}

export async function refreshSlackUserToken({
  clientId,
  refreshToken,
  fetchFn = fetch,
} = {}) {
  const cleanClientId = String(clientId || getOAuthClientConfig().clientId).trim();
  const cleanRefresh = String(refreshToken || '').trim();
  if (!cleanClientId || !cleanRefresh) {
    throw new Error('Missing clientId or refreshToken for Slack token refresh');
  }

  const body = new URLSearchParams({
    client_id: cleanClientId,
    grant_type: 'refresh_token',
    refresh_token: cleanRefresh,
  });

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

  const userToken = String(data?.authed_user?.access_token || data?.access_token || '').trim();
  if (!userToken) {
    throw new Error('Slack refresh did not return a new access_token');
  }

  const nextRefresh = String(data?.authed_user?.refresh_token || data?.refresh_token || cleanRefresh).trim();
  const rawExpires = Number(data?.authed_user?.expires_in || data?.expires_in || 0);
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.round(rawExpires) : 0;
  const tokenExpiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;

  return {
    userToken,
    refreshToken: nextRefresh,
    expiresIn,
    tokenExpiresAt,
  };
}

export async function ensureFreshUserToken(
  db,
  { force = false, bufferMs = 15 * 60 * 1000, fetchFn = fetch, clientId } = {}
) {
  const cfg = loadConfig();
  if (cfg.demoMode || !cfg.userToken || !cfg.refreshToken) {
    return cfg;
  }
  if (!force && (!cfg.tokenExpiresAt || Date.now() + bufferMs < cfg.tokenExpiresAt)) {
    return cfg;
  }

  const hasLockApi = Boolean(db && typeof db.tryAcquireLock === 'function' && typeof db.releaseLock === 'function');
  const ownerId = `${process.pid}-${crypto.randomUUID()}`;
  let acquired = !hasLockApi;

  if (hasLockApi) {
    acquired = db.tryAcquireLock(OAUTH_REFRESH_LOCK_KEY, ownerId, 15000);
    if (!acquired) {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        await sleep(250);
        const reloaded = loadConfig();
        if (reloaded.refreshToken !== cfg.refreshToken || reloaded.userToken !== cfg.userToken) {
          return reloaded;
        }
        if (db.tryAcquireLock(OAUTH_REFRESH_LOCK_KEY, ownerId, 15000)) {
          acquired = true;
          break;
        }
      }
      if (!acquired) {
        return loadConfig();
      }
    }
  }

  try {
    const latest = loadConfig();
    if (latest.demoMode || !latest.userToken || !latest.refreshToken) {
      return latest;
    }
    if (latest.refreshToken !== cfg.refreshToken || latest.userToken !== cfg.userToken) {
      if (force || !latest.tokenExpiresAt || Date.now() + bufferMs < latest.tokenExpiresAt) {
        return latest;
      }
    }
    if (!force && (!latest.tokenExpiresAt || Date.now() + bufferMs < latest.tokenExpiresAt)) {
      return latest;
    }

    const rotated = await refreshSlackUserToken({
      clientId: clientId || getOAuthClientConfig().clientId,
      refreshToken: latest.refreshToken,
      fetchFn,
    });

    const nextCfg = saveConfig({
      userToken: rotated.userToken,
      refreshToken: rotated.refreshToken,
      tokenExpiresAt: rotated.tokenExpiresAt,
    });
    if (db && typeof db.setKv === 'function') {
      db.setKv('auth_notice', null);
    }
    return nextCfg;
  } catch (err) {
    const code = err?.slackError || '';
    if (TERMINAL_REFRESH_ERRORS.has(code) && db && typeof db.setKv === 'function') {
      db.setKv('auth_notice', {
        code,
        message: 'Slack 登录凭证已过期，请点击「重新登录」完成授权。',
        updatedAt: Date.now(),
      });
    }
    throw err;
  } finally {
    if (hasLockApi && acquired) {
      try {
        db.releaseLock(OAUTH_REFRESH_LOCK_KEY, ownerId);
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
  <title>${escapeHtml(title)} - Antigravity Slack Sidebar</title>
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
    authorizeUrl: '',
    redirectUri: '',
    localCallbackUrl: '',
    port: 0,
    error: '',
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
      authorizeUrl: session.authorizeUrl,
      redirectUri: session.redirectUri,
      localCallbackUrl: session.localCallbackUrl,
      port: session.port,
      error: session.error,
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
    clientId,
    redirectUri,
    preferredPort = DEFAULT_OAUTH_PORT,
    timeoutMs = 5 * 60 * 1000,
    fetchFn = fetch,
  } = {}) {
    const defaults = getOAuthClientConfig();
    const cleanClientId = String(clientId ?? defaults.clientId).trim();
    if (!cleanClientId) {
      throw new Error('Slack 公共客户端 Client ID 未配置。');
    }

    closeServers();
    const gen = ++sessionGen;
    const pkce = generatePkcePair();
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
              detail: `Slack 返回错误：${oauthErr}。请返回 Antigravity 重试。`,
            })
          );
          res.once('finish', () => closeServers());
          return;
        }

        const incomingState = reqUrl.searchParams.get('state') || '';
        if (gen !== sessionGen || !timingSafeEqualStr(incomingState, expectedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '安全校验失败',
              detail: 'OAuth state 不匹配或会话已失效，请返回 Antigravity 重新发起登录。',
            })
          );
          return;
        }

        const code = reqUrl.searchParams.get('code') || '';
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: '缺少授权码',
              detail: '回调请求未携带有效的授权码，请返回 Antigravity 重试。',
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
              detail: '你可以关闭此标签页并返回 Antigravity Slack 侧边栏。',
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
            clientId: cleanClientId,
            code,
            codeVerifier: pkce.codeVerifier,
            redirectUri: boundRedirectUri,
            fetchFn,
          });
          if (gen !== sessionGen) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml({
                ok: false,
                title: '登录已取消',
                detail: '当前登录流程已被取消或替换，请返回 Antigravity 确认。',
              })
            );
            return;
          }

          const account = onAuthorized
            ? await onAuthorized(tokenData)
            : {
                userId: tokenData.userId,
                userName: tokenData.userId,
                teamName: tokenData.teamName,
              };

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
              title: 'Slack 授权成功',
              detail: '已保存你的用户凭证并切回同步模式，请返回 Antigravity 侧边栏（可关闭此页面）。',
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
              detail: err?.message || '请返回 Antigravity 重新点击登录按钮再试。',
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

    activeServers.push(primaryServer);
    const actualPort = primaryServer.address()?.port || desiredPort;
    const localCallbackUrl = `http://127.0.0.1:${actualPort}/oauth/callback`;
    expectedState = `${crypto.randomBytes(24).toString('hex')}.${actualPort}`;

    if (actualPort > 0) {
      const ipv6Server = http.createServer(requestHandler);
      try {
        await listenServer(ipv6Server, actualPort, '::1');
        activeServers.push(ipv6Server);
      } catch {
        try {
          ipv6Server.close();
        } catch {
          // ignore
        }
      }
    }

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
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: pkce.codeChallengeMethod,
    });

    const now = Date.now();
    session = {
      status: 'waiting',
      authorizeUrl,
      redirectUri: boundRedirectUri,
      localCallbackUrl,
      port: actualPort,
      error: '',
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
