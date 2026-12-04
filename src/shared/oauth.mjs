import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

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

export function readManifestYaml(pluginRoot) {
  return fs.readFileSync(path.join(pluginRoot, 'slack-app-manifest.yaml'), 'utf8');
}

export function buildManifestCreateUrl(manifestYaml) {
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(String(manifestYaml || ''))}`;
}

export function buildSlackAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  userScopes = USER_OAUTH_SCOPES,
}) {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', String(clientId || '').trim());
  url.searchParams.set('user_scope', Array.from(userScopes).join(','));
  url.searchParams.set('redirect_uri', String(redirectUri || ''));
  url.searchParams.set('state', String(state || ''));
  return url.toString();
}

export async function exchangeSlackOAuthCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
  fetchFn = fetch,
}) {
  const body = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    client_secret: String(clientSecret || '').trim(),
    code: String(code || '').trim(),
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
    throw new Error(`Slack OAuth HTTP ${res.status}`);
  }

  const data = await res.json();
  if (!data?.ok) {
    throw new Error(`Slack OAuth error: ${data?.error || 'unknown_error'}`);
  }

  const userToken = String(data?.authed_user?.access_token || '').trim();
  if (!userToken) {
    throw new Error('Slack 未返回用户身份令牌 (authed_user.access_token)，请确认已在 App Manifest 配置 User Scopes。');
  }

  return {
    userToken,
    userId: String(data?.authed_user?.id || '').trim(),
    teamId: String(data?.team?.id || '').trim(),
    teamName: String(data?.team?.name || '').trim(),
    scope: String(data?.authed_user?.scope || '').trim(),
  };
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
    clientSecret,
    port = 29481,
    timeoutMs = 5 * 60 * 1000,
    fetchFn = fetch,
  } = {}) {
    const cleanClientId = String(clientId || '').trim();
    const cleanClientSecret = String(clientSecret || '').trim();
    if (!cleanClientId || !cleanClientSecret) {
      throw new Error('请先填写 Slack App 的 Client ID 和 Client Secret。');
    }

    closeServers();
    const gen = ++sessionGen;
    expectedState = crypto.randomBytes(24).toString('hex');
    let completed = false;
    let boundRedirectUri = '';

    const requestHandler = async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://localhost');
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
            clientSecret: cleanClientSecret,
            code,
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
              detail: '已保存你的用户凭证并切回实时消息，请返回 Antigravity 侧边栏（可关闭此页面）。',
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
              detail: err?.message || '请检查 Client ID / Secret 或回调地址是否一致后重试。',
            })
          );
        } finally {
          res.once('finish', () => closeServers());
          const fallbackClose = setTimeout(() => closeServers(), 150);
          fallbackClose.unref?.();
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Error');
        }
        closeServers();
      }
    };

    const primaryPort = Number(port);
    const primaryServer = http.createServer(requestHandler);
    try {
      await listenServer(primaryServer, primaryPort, '127.0.0.1');
    } catch (err) {
      try {
        primaryServer.close();
      } catch {}
      if (err?.code === 'EADDRINUSE') {
        throw new Error(`本地 OAuth 回调端口 ${primaryPort} 已被占用，请释放端口或通过 SLACK_OAUTH_PORT 修改后重试。`);
      }
      throw new Error(`启动本地 OAuth 回调服务失败: ${err?.message || err}`);
    }

    activeServers.push(primaryServer);
    const actualPort = primaryServer.address()?.port || primaryPort;
    boundRedirectUri = `http://localhost:${actualPort}/oauth/callback`;

    if (primaryPort > 0) {
      const ipv6Server = http.createServer(requestHandler);
      try {
        await listenServer(ipv6Server, actualPort, '::1');
        activeServers.push(ipv6Server);
      } catch {
        try {
          ipv6Server.close();
        } catch {}
      }
    }

    const authorizeUrl = buildSlackAuthorizeUrl({
      clientId: cleanClientId,
      redirectUri: boundRedirectUri,
      state: expectedState,
    });

    const now = Date.now();
    session = {
      status: 'waiting',
      authorizeUrl,
      redirectUri: boundRedirectUri,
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
