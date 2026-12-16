// What a Bot added by its xoxb- token is not allowed to do, and how to fix it.
//
// Slack fixes a token's scopes when its app is installed, so adding the token
// again changes nothing: the app needs the scope and has to be installed again.
// The manager app does both once a person allowed it (app-manager.mjs). Where it
// cannot, or the person does not want it, the scopes are added with the saved
// configuration token and the person installs the app from its own page.
// A Bot the factory created authorizes again instead (ensureBotAppScopes).
import { getAppManager, installBotApp, runWithManager } from './app-manager.mjs';
import { getIdentityById, loadConfig, upsertIdentityConfig } from './config.mjs';
import { addBotAppScopes, BOT_OAUTH_SCOPES, isDeadTokenError } from './oauth.mjs';
import { slackCall, verifyIdentityToken } from './slack-api.mjs';

// What each scope is for, as the end of 「这个 Bot 还不能…」.
const SCOPE_USES = [
  ['读取图片和文件', ['files:read']],
  ['发送图片和文件', ['files:write']],
  ['退出频道', ['channels:manage', 'groups:write']],
  ['自己加入频道', ['channels:join']],
  ['读取公开频道', ['channels:read', 'channels:history']],
  ['读取私有频道', ['groups:read', 'groups:history']],
  ['发送消息', ['chat:write']],
  ['显示成员名字', ['users:read']],
];

const APPS_PAGE = 'https://api.slack.com/apps';

const RATE_LIMITED = 'Slack 限制了修改应用的频率，请过一分钟再试。';
const NEEDS_ADMIN = '你的工作区要管理员批准，才能安装应用。';

// Why Slack does not let the manager install an app, in words.
const REFUSALS = {
  app_managed_by_other_manager_app: '它的应用已经归另一个管理应用管。',
  app_not_found: '点 Allow 的 Slack 账号不是它的应用的所有者。',
  admin_approval_required: NEEDS_ADMIN,
  app_approval_request_eligible: NEEDS_ADMIN,
  app_approval_request_pending: NEEDS_ADMIN,
  app_approval_request_denied: '工作区管理员拒绝了这个应用。',
};

const gapKey = (identityId) => `bot_scope_gap:${identityId}`;

// A Bot that the panel cannot send through OAuth: it has no client credentials.
export function isTokenBot(identity) {
  return identity?.kind === 'bot' && Boolean(identity.accessToken) && !(identity.clientId && identity.clientSecret);
}

// Where a person gives the identity a permission it lacks, for a tool's answer.
export function howToGrant(identity) {
  return isTokenBot(identity)
    ? `身份「${identity.name}」是粘贴 xoxb- Token 接入的 Bot：请用户在 Slack 侧栏的设置里点「补上权限」，再按提示操作。`
    : `请用户在 Slack 侧栏的设置里给身份「${identity.name}」点「重新授权」。`;
}

// The saved gap as the panels show it, or null when nothing is missing or the
// token was never checked.
export function getScopeGap(db, identity) {
  if (!isTokenBot(identity)) return null;
  const saved = db.getKv(gapKey(identity.id), null);
  if (!saved?.missing?.length) return null;
  return {
    missing: saved.missing,
    uses: SCOPE_USES.filter(([, scopes]) => scopes.some((s) => saved.missing.includes(s))).map(([use]) => use),
    step: saved.step || 'found',
    note: saved.note || '',
    pageUrl: saved.pageUrl || '',
  };
}

// Saves what a token's granted scopes leave out. scopes is null when Slack did
// not say, which changes nothing. A gap that is still there keeps its step.
export function recordBotScopes(db, identity, scopes) {
  if (!isTokenBot(identity) || !Array.isArray(scopes)) return;
  const saved = db.getKv(gapKey(identity.id), null);
  const missing = BOT_OAUTH_SCOPES.filter((s) => !scopes.includes(s));
  if ((saved?.missing || []).join() === missing.join()) return;
  db.setKv(gapKey(identity.id), missing.length > 0 ? { ...saved, missing } : null);
  db.bumpSyncSeq();
}

// Asks Slack what the Bot's token holds now, and saves the gap.
export async function checkBotScopes(db, identity) {
  if (!isTokenBot(identity)) return;
  const { scopes } = await verifyIdentityToken(identity.accessToken);
  if (!scopes) throw new Error('Slack 没有说明这个 Token 有哪些权限，请稍后再试。');
  recordBotScopes(db, identity, scopes);
}

async function findBotAppId(identity) {
  if (identity.appId) return identity.appId;
  if (!identity.botId) return '';
  const { bot } = await slackCall('bots.info', identity.accessToken, { bot: identity.botId }, { retries: 0 });
  return String(bot?.app_id || '');
}

function saveStep(db, identityId, step, note = '', pageUrl = '') {
  const saved = db.getKv(gapKey(identityId), null);
  db.setKv(gapKey(identityId), { ...saved, step, note, pageUrl });
  db.bumpSyncSeq();
}

// OAuth & Permissions: the scopes, the install button and the token.
const appPage = (appId) => `${APPS_PAGE}/${encodeURIComponent(appId)}/oauth`;

const codeOf = (err) => err?.slackError || err?.message || '未知错误';

// Leaves the install to the person. why says what the manager could not do.
async function prepareByHand(db, identity, appId, why = '') {
  const { configToken, configRefreshToken } = loadConfig().appFactory;
  if (!configToken && !configRefreshToken) {
    saveStep(db, identity.id, 'manual', why, appPage(appId));
    return;
  }
  try {
    await addBotAppScopes(db, appId);
    saveStep(db, identity.id, 'reinstall', why, appPage(appId));
  } catch (err) {
    if (err?.slackError === 'ratelimited') {
      saveStep(db, identity.id, 'found', RATE_LIMITED);
    } else {
      const note = isDeadTokenError(err)
        ? '保存的 Slack 配置令牌已失效，面板不能替它加权限。'
        : `面板改不了它的应用（${codeOf(err)}）。`;
      saveStep(db, identity.id, 'manual', why || note, appPage(appId));
    }
  }
}

// Has the manager install the Bot's app and saves the token it got. Answers
// whether the Bot now holds every scope; what is left to do is its next step.
async function installByManager(db, identityId, appId, managerToken) {
  // Read now: the person may have changed or removed the Bot before they allowed.
  const identity = getIdentityById(loadConfig(), identityId);
  if (!identity) return true;
  let botToken;
  try {
    botToken = await installBotApp(managerToken, appId);
  } catch (err) {
    if (isDeadTokenError(err)) throw err;
    if (err?.slackError === 'ratelimited') saveStep(db, identityId, 'found', RATE_LIMITED);
    else await prepareByHand(db, identity, appId, REFUSALS[err?.slackError] || `插件没能重新安装它的应用（${codeOf(err)}）。`);
    return false;
  }
  // An expiring token is not kept: a Bot added by token has no way to renew it.
  if (botToken.startsWith('xoxb-') && botToken !== identity.accessToken) {
    upsertIdentityConfig({ id: identityId, accessToken: botToken });
    db.setKv(`identity_auth_notice:${identityId}`, null);
  }
  const current = getIdentityById(loadConfig(), identityId);
  // Without an answer the gap stays, and the panel asks again.
  await checkBotScopes(db, current).catch(() => {});
  if (!getScopeGap(db, current)) return true;
  saveStep(db, identityId, 'reinstall', '应用已经重新安装，但还没检测到新权限。', appPage(appId));
  return false;
}

// Gives the Bot its missing scopes, or saves the one step left to the person:
//   allow      allow the manager app on pageUrl; the rest follows by itself
//   token      save a configuration token: there is none, or Slack refused it
//   reinstall  the app has the scopes; install it again on pageUrl
//   manual     add the scopes on pageUrl, then install it again
//   found      nothing was done yet; note says why when a try did not go through
// byHand leaves the app without a manager.
export async function prepareBotScopes(db, identity, { byHand = false } = {}) {
  await checkBotScopes(db, identity);
  if (!getScopeGap(db, identity)) return;

  const appId = await findBotAppId(identity).catch(() => '');
  if (!appId) {
    saveStep(db, identity.id, 'manual', '没查到它属于哪个 Slack 应用，请在打开的列表里选择它。', APPS_PAGE);
    return;
  }
  if (byHand) {
    await prepareByHand(db, identity, appId);
    return;
  }
  if (!getAppManager(identity.teamId)) {
    const { configToken, configRefreshToken, teamId } = loadConfig().appFactory;
    if (!configToken && !configRefreshToken) {
      saveStep(db, identity.id, 'token', '补上权限要先保存一个 Slack 配置令牌。');
      return;
    }
    if (teamId && teamId !== identity.teamId) {
      saveStep(db, identity.id, 'token', '保存的 Slack 配置令牌属于另一个工作区。');
      return;
    }
  }
  try {
    const allowUrl = await runWithManager(db, identity.teamId, identity.id, (token) =>
      installByManager(db, identity.id, appId, token)
    );
    if (allowUrl) saveStep(db, identity.id, 'allow', '', allowUrl);
  } catch (err) {
    if (err?.slackError === 'ratelimited') saveStep(db, identity.id, 'found', RATE_LIMITED);
    else if (isDeadTokenError(err)) saveStep(db, identity.id, 'token', '保存的 Slack 配置令牌已失效，请换一个新的。');
    else if (err?.slackError) await prepareByHand(db, identity, appId, `插件没能创建管理应用（${codeOf(err)}）。`);
    else throw err;
  }
}
