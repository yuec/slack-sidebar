// The manager app: one Slack app per host and workspace that installs the apps
// of Bots added by token again, so a person allows it once and never opens an
// app page (https://docs.slack.dev/app-management/add-to-slack).
//
// Slack ties an app to its manager for good, even after the manager lets go of
// it, and counts the requests of all managed apps against one limit. So an app
// is only adopted when the person asked for this Bot's permissions, and the
// manager's credentials outlive the configuration token that created it.
import { randomUUID } from 'node:crypto';
import { loadConfig, saveAppManager } from './config.mjs';
import {
  addMissingBotScopes,
  configTokenCall,
  createOAuthSessionManager,
  createSlackApp,
  getOAuthClientConfig,
  isDeadTokenError,
  refreshSlackOAuthToken,
} from './oauth.mjs';
import { getActiveHostId } from './paths.mjs';
import { slackCall } from './slack-api.mjs';

const MANAGER_SCOPES = ['app_configurations:read', 'app_configurations:write', 'managed_apps:install'];
const REFRESH_EARLY_MS = 5 * 60 * 1000;
const LOCK_MS = 2 * 60 * 1000;
const APP_GONE = new Set(['app_not_found', 'invalid_app_id']);

export function getAppManager(teamId) {
  return loadConfig().appManagers[teamId] || null;
}

function managerManifest() {
  return {
    display_information: {
      name: `Slack Sidebar Manager ${getActiveHostId()}`.trim().slice(0, 35),
      description: 'Installs your Slack Sidebar Bots again when they need new permissions',
    },
    oauth_config: {
      redirect_urls: [getOAuthClientConfig().redirectUri],
      scopes: { user: MANAGER_SCOPES },
    },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: true },
  };
}

// The manager app to allow: the saved one, or a new one when there is none or
// the person deleted it in Slack.
async function ensureManagerApp(db, teamId) {
  const saved = getAppManager(teamId);
  if (saved) {
    const isGone = await configTokenCall(db, 'apps.manifest.export', { app_id: saved.appId }).then(
      () => false,
      (err) => APP_GONE.has(err?.slackError)
    );
    if (!isGone) return saved;
  }
  const { appId, clientId, clientSecret } = await createSlackApp(db, managerManifest());
  return saveAppManager(teamId, {
    appId, clientId, clientSecret, accessToken: '', refreshToken: '', tokenExpiresAt: 0,
  });
}

// The manager's token, or '' when the person has to allow it (again).
async function freshManagerToken(teamId) {
  const manager = getAppManager(teamId);
  if (!manager?.accessToken) return '';
  if (!manager.refreshToken || Date.now() + REFRESH_EARLY_MS < manager.tokenExpiresAt) return manager.accessToken;
  try {
    const { accessToken, refreshToken, tokenExpiresAt } = await refreshSlackOAuthToken(manager);
    saveAppManager(teamId, { accessToken, refreshToken, tokenExpiresAt });
    return accessToken;
  } catch (err) {
    // Without an answer from Slack the token may still be good later.
    if (!err?.slackError || err.slackError === 'ratelimited') throw err;
    return '';
  }
}

// The Allow page of each workspace's manager app, and the Bots that wait for it.
const allows = new Map();

function allowOf(teamId) {
  let allow = allows.get(teamId);
  if (!allow) {
    const jobs = new Map();
    const session = createOAuthSessionManager({
      onAuthorized: async ({ accessToken, refreshToken, tokenExpiresAt, teamId: allowedTeamId }) => {
        if (allowedTeamId && allowedTeamId !== teamId) {
          // Made with a configuration token of another workspace: of no use here.
          saveAppManager(teamId, null);
          throw new Error('保存的 Slack 配置令牌属于另一个工作区。请换成这个 Bot 所在工作区的配置令牌，再试一次。');
        }
        saveAppManager(teamId, { accessToken, refreshToken, tokenExpiresAt });
        const waiting = [...jobs.values()];
        jobs.clear();
        let isDone = true;
        for (const job of waiting) isDone = (await job(accessToken).catch(() => false)) && isDone;
        return {
          detail: isDone ? '权限已经补上，可以关闭此页面。' : '还差一步，请返回 Slack 侧边栏查看（可关闭此页面）。',
        };
      },
    });
    allow = { jobs, session };
    allows.set(teamId, allow);
  }
  return allow;
}

// Runs job(token) with the manager of a workspace. job answers whether it is
// done and keeps its own failures, except for a token Slack no longer takes.
// Returns '' when it ran, or the page where the person allows the manager: the
// job runs once they did. key names the job, so asking twice runs it once.
export async function runWithManager(db, teamId, key, job) {
  const lock = `app_manager_lock:${teamId}`;
  const owner = randomUUID();
  if (!db.tryAcquireLock(lock, owner, LOCK_MS)) throw new Error('正在给另一个 Bot 补权限，请稍后再试。');
  try {
    const token = await freshManagerToken(teamId);
    if (token) {
      try {
        await job(token);
        return '';
      } catch (err) {
        if (!isDeadTokenError(err)) throw err;
      }
    }
    const { jobs, session } = allowOf(teamId);
    let status = session.getStatus();
    if (status.status === 'exchanging') throw new Error('正在处理你的授权，请稍等几秒。');
    if (status.status !== 'waiting') {
      const { appId, clientId, clientSecret } = await ensureManagerApp(db, teamId);
      status = await session.start({ kind: 'user', appId, clientId, clientSecret, userScopes: MANAGER_SCOPES });
    }
    jobs.set(key, job);
    return status.authorizeUrl;
  } finally {
    db.releaseLock(lock, owner);
  }
}

// Adds the missing scopes to a Bot's app and installs it again, adopting the
// app first when it has no manager yet. Returns the token Slack issued, or ''.
export async function installBotApp(token, appId) {
  const call = (method, body) => slackCall(method, token, body, { httpMethod: 'POST', retries: 0, timeoutMs: 12000 });
  try {
    await addMissingBotScopes(call, appId);
  } catch (err) {
    if (!err?.slackError || err.slackError === 'ratelimited' || isDeadTokenError(err)) throw err;
    // Not managed yet. If it is, the second try gives the reason that counts.
    await call('apps.connectManager', { app_id: appId }).catch((refusal) => {
      if (refusal?.slackError !== 'app_already_managed') throw refusal;
    });
    await addMissingBotScopes(call, appId);
  }
  const { api_access_tokens: tokens } = await call('apps.managedInstall', { app_id: appId });
  return String(tokens?.bot_access_token || '');
}
