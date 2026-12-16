// The files a message takes to Slack.
//
// The model names them by path, and this process reads them outside any sandbox
// its host keeps the model in. So a path is checked before it is read: files
// that hold credentials never leave, whatever a prompt says. A panel sends the
// bytes of files its person picked, which need no such check.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDataDir, getDefaultDataDir } from './paths.mjs';

export const MAX_OUTGOING_FILES = 10;
// All files of one message together. The panel's limit is lower: its bytes pass
// through the host as base64. src/client/panel-client.ts repeats it.
export const MAX_OUTGOING_BYTES = 50 * 1024 * 1024;
export const MAX_PANEL_BYTES = 10 * 1024 * 1024;

// Files that are credentials by their name. A .key or .pem is judged by its text
// instead: Keynote documents end in .key, and a certificate is no secret.
const SECRET_NAMES = [
  /^.*\.env(\.(?!example$|sample$|template$|dist$).*)?$/,
  /\.(p12|pfx|jks|keystore|kdbx|ppk|keychain|keychain-db)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)[^.]*$/,
  /^\.(npmrc|netrc|pgpass|pypirc|htpasswd|git-credentials|credentials\.json|claude\.json)$/,
  /^(credentials|credentials\.json|auth\.json|oauth_creds\.json)$/,
  /^\.?(bash|zsh|python|node_repl|psql|mysql)_history$/,
];
const SECRET_FOLDERS = /\/(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|\.config\/gcloud|library\/keychains)\//;

// Text that is a credential wherever it stands, told by its own form.
const SECRET_TEXT = [
  ['Slack Token', /\bxox[abeoprs]-[\w-]{20,}|\bxoxe\.xox[bp]-[\w-]{20,}|\bxapp-[\w-]{20,}/],
  ['私钥', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['GitHub Token', /\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_\w{50,}/],
  ['API Key', /\bsk-(?:ant|proj|svcacct)-[\w-]{20,}|\bsk-[A-Za-z0-9]{40,}/],
  ['AWS 密钥', /aws_secret_access_key\s*[=:]\s*\S{20,}/i],
];

function realPath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return '';
  }
}

function isInside(dir, target) {
  return Boolean(dir) && (target === dir || target.startsWith(dir + path.sep));
}

// The plugin's own folders hold its tokens and message cache. Attachments
// saved from Slack, in files/, may be sent on.
function isPluginData(target) {
  const dataDir = realPath(getDataDir());
  if (dataDir && isInside(path.join(dataDir, 'files'), target)) return false;
  return isInside(dataDir, target) || isInside(realPath(getDefaultDataDir()), target);
}

function isSecretPath(target) {
  const lower = target.toLowerCase();
  const name = path.basename(lower);
  return SECRET_NAMES.some((re) => re.test(name)) || SECRET_FOLDERS.test(lower) || isPluginData(target);
}

function secretIn(bytes) {
  if (bytes.subarray(0, 8192).includes(0)) return '';
  const text = bytes.toString('latin1');
  return SECRET_TEXT.find(([, re]) => re.test(text))?.[0] || '';
}

// Slack shows the name; a path or a control character in it is not one.
function cleanName(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) || 'file';
}

function checkCount(list) {
  if (list.length > MAX_OUTGOING_FILES) throw new Error(`一条消息最多带 ${MAX_OUTGOING_FILES} 个附件。`);
}

function tooLarge(limit) {
  return new Error(`附件合计超过 ${limit / 1024 / 1024} MB，没有发送。`);
}

// Reads the files at the paths the model gave, or throws why one may not go.
export function readOutgoingFiles(paths) {
  const list = (Array.isArray(paths) ? paths : []).map((p) => String(p || '').trim()).filter(Boolean);
  checkCount(list);
  let total = 0;
  return list.map((given) => {
    const full = given.startsWith('~/') ? path.join(os.homedir(), given.slice(2)) : given;
    if (!path.isAbsolute(full)) throw new Error(`附件要用绝对路径：${given}`);
    const real = realPath(full);
    const stat = real ? fs.statSync(real) : null;
    if (!stat?.isFile()) throw new Error(`找不到文件：${given}`);
    const name = cleanName(full);
    // A link is judged by what it is called and by what it leads to.
    if (isSecretPath(path.normalize(full)) || isSecretPath(real)) {
      throw new Error(`「${name}」可能存有密钥或登录凭证，插件不发送它。需要的话，请用户自己在 Slack 里上传。`);
    }
    if (stat.size === 0) throw new Error(`「${name}」是空文件，Slack 不接收。`);
    total += stat.size;
    if (total > MAX_OUTGOING_BYTES) throw tooLarge(MAX_OUTGOING_BYTES);
    const bytes = fs.readFileSync(real);
    const secret = secretIn(bytes);
    if (secret) {
      throw new Error(`「${name}」里有 ${secret}，没有发送。请先把它去掉，或者请用户自己在 Slack 里上传。`);
    }
    return { name, bytes };
  });
}

// Decodes the files a panel sent: { name, data } with base64 data.
export function decodePanelFiles(files) {
  const list = Array.isArray(files) ? files : [];
  checkCount(list);
  let total = 0;
  return list.map((file) => {
    const name = cleanName(file?.name);
    const bytes = Buffer.from(String(file?.data || ''), 'base64');
    if (bytes.length === 0) throw new Error(`「${name}」是空文件，Slack 不接收。`);
    total += bytes.length;
    if (total > MAX_PANEL_BYTES) throw tooLarge(MAX_PANEL_BYTES);
    return { name, bytes };
  });
}
