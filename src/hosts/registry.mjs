import { spawn } from 'node:child_process';
import { getActiveHostId } from '../shared/paths.mjs';

const ADAPTERS = new Map();

const VALID_PERMISSION_MODES = new Set([
  'dontAsk',
  'acceptEdits',
  'plan',
  'default',
  'bypassPermissions',
]);
const VALID_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

// A host's adapter is its profile: everything that differs between hosts is
// declared here, so shared code asks the profile instead of naming a host.
//   session        where a call says which conversation it belongs to:
//                  { from: 'meta' } (each call's _meta.threadId),
//                  { from: 'env', envVar } (fixed when the MCP process starts)
//                  or { from: 'none' }
//   pollMode       who runs the poller: 'managed' (a detached process the MCP
//                  server supervises), 'embedded' (inside the MCP server) or
//                  'external' (the host starts it)
//   createPollingGuard()  optional; a managed poller stops when it says false
//   panel          'mcp-app' (the React panel, served as an MCP App) or 'native'
//                  (the host draws its own pane; no MCP App entry is offered)
//   opensSystemBrowser    links open in the system browser through the server
//   bindingInstruction    how the model learns which identity is bound
//   manifestPath          the package manifest that carries the version
//   handshakePrompt(identity)  optional; the message that registers a binding
//   package        the plugin package built for the host: its folder, the
//                  manifest that names it, the files kept in the folder and
//                  the files the build copies in ([from, to] in the repository)
//   docs           what the README's host tables say about the host
//                  (scripts/gen-docs.mjs): its name, how to open the panel,
//                  the panel's form, sync and notify notes, and the session
//                  note when session.from is none
//   capabilities.backgroundWhenBound  a bound session always takes wakeups
//                  in the background, never through a live panel
const POLL_MODES = new Set(['external', 'embedded', 'managed', 'disabled']);

// Hosts that report the conversation on their own bind it through the panel.
export const THREAD_BINDING_INSTRUCTION =
  '1. Open Slack Sidebar with no arguments. Use the identity bound to the current session. Leave OAuth and explicit takeovers to the user. If session context is unavailable, ask the user to choose an identity.';
const SESSION_SOURCES = new Set(['meta', 'env', 'none']);
const PANELS = new Set(['mcp-app', 'native']);

// Not a host: one MCP server for every host at once, used by diagnostics and
// tests. Calls carry the thread in _meta, as Codex's do.
export const ALL_HOSTS = Object.freeze({
  id: 'all',
  label: 'All hosts',
  servesAllHosts: true,
  session: Object.freeze({ from: 'meta' }),
  panel: 'mcp-app',
  threadAdapterId: 'codex',
  pollMode: 'external',
  opensSystemBrowser: true,
  bindingInstruction: THREAD_BINDING_INSTRUCTION,
  manifestPath: 'plugin.json',
  capabilities: Object.freeze({}),
});

export function registerHostAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('Host adapter must be an object');
  }
  const id = String(adapter.id || '')
    .trim()
    .toLowerCase();
  if (!id) {
    throw new Error('Host adapter requires a non-empty id');
  }
  const normalized = {
    defaultTimeoutSec: 600,
    sessionEnvVars: [],
    capabilities: {},
    session: { from: 'none' },
    panel: 'mcp-app',
    opensSystemBrowser: false,
    bindingInstruction: '',
    manifestPath: 'plugin.json',
    ...adapter,
    id,
  };
  if (!POLL_MODES.has(normalized.pollMode) || normalized.pollMode === 'disabled') {
    throw new Error(`Host "${id}" needs a pollMode of managed, embedded or external`);
  }
  if (!PANELS.has(normalized.panel)) {
    throw new Error(`Host "${id}" needs a panel of mcp-app or native`);
  }
  if (!SESSION_SOURCES.has(normalized.session?.from) ||
      (normalized.session.from === 'env' && !normalized.session.envVar)) {
    throw new Error(`Host "${id}" needs session.from of meta, env (with envVar) or none`);
  }
  ADAPTERS.set(id, normalized);
  return normalized;
}

export function unregisterHostAdapter(id) {
  const clean = String(id || '')
    .trim()
    .toLowerCase();
  if (!clean) return false;
  return ADAPTERS.delete(clean);
}

export function listHostAdapters() {
  return Array.from(ADAPTERS.values());
}

export function listHostAdapterIds() {
  return Array.from(ADAPTERS.keys());
}

export function getHostAdapter(id, { strict = false } = {}) {
  const clean = String(id || '')
    .trim()
    .toLowerCase();
  if (clean && ADAPTERS.has(clean)) {
    return ADAPTERS.get(clean);
  }
  if (strict || clean) {
    return null;
  }
  return ADAPTERS.get('antigravity') || listHostAdapters()[0] || null;
}

// The profile of a host the server runs as. An unknown host is an error, never
// a silent default.
export function getHostProfile(id) {
  const clean = String(id || '')
    .trim()
    .toLowerCase();
  if (clean === ALL_HOSTS.id) return ALL_HOSTS;
  const adapter = ADAPTERS.get(clean);
  if (!adapter) {
    throw new Error(`Unknown host "${id}". Valid hosts: ${listHostAdapterIds().join(', ')}, ${ALL_HOSTS.id}`);
  }
  return adapter;
}

// A child the poller starts to deliver a wakeup never polls. An explicit mode
// wins; otherwise the host's own.
export function getActivePollMode({ env = process.env, hostId = undefined } = {}) {
  if (env?.SLACK_SIDEBAR_DISPATCH === '1') return 'disabled';
  const explicit = String(env?.SLACK_SIDEBAR_POLL_MODE || '')
    .trim()
    .toLowerCase();
  if (POLL_MODES.has(explicit)) return explicit;
  return getHostProfile(getActiveHostId({ hostId, env })).pollMode;
}

// The conversation a call belongs to, as the host reports it.
export function sessionIdFrom(profile, extra, env = process.env) {
  const source = profile?.session || {};
  const raw = source.from === 'meta' ? extra?._meta?.threadId
    : source.from === 'env' ? env?.[source.envVar] : '';
  return typeof raw === 'string' ? raw.trim() : '';
}

// The adapter a conversation-bound identity targets for background wakeups.
export function threadAdapterOf(profile) {
  return profile?.threadAdapterId || profile?.id || '';
}

export function deliversInBackgroundWhenBound(target) {
  return Boolean(target?.sessionId && getHostAdapter(target.adapter, { strict: true })?.capabilities?.backgroundWhenBound);
}

export function buildHandshakePrompt(identity) {
  const adapter = getHostAdapter(identity?.target?.adapter);
  if (typeof adapter?.handshakePrompt === 'function') return adapter.handshakePrompt(identity);
  const name = identity?.name || identity?.handle || identity?.id || 'Slack Agent';
  const team = identity?.teamName || identity?.teamId || 'unknown';
  const adapterId = adapter?.id || '';
  const envHint =
    (Array.isArray(adapter?.sessionEnvVars) && adapter.sessionEnvVars.length > 0
      ? adapter.sessionEnvVars.join(' / ')
      : '当前会话 ID');
  return [
    `[Slack Identity Bound] 本对话已绑定 Slack 身份：@${name} (identityId=${identity.id}, kind=${identity.kind}, workspace=${team}, adapter=${adapterId})。`,
    `请记住在后续调用 Slack 工具（如 slack_list_channels / slack_read_messages / slack_send_message）时传入 identityId="${identity.id}"。`,
    `若当前环境可读取会话 ID（${envHint}），可调用一次 slack_bind_conversation(identityId="${identity.id}", conversationId="<值>", adapter="${adapterId}") 登记后台唤醒目标；在 ${adapter?.label || adapterId} 无头模式下 Sidecar 也会自动记录并复用返回的会话 ID。`,
    '注意：这是本地握手登记，不要向 Slack 频道发送任何消息。',
  ].join('\n');
}

function normalizeStringList(raw, max = 30, { deduplicate = true } = {}) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.map((x) => String(x || '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    items = raw
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  const final = deduplicate ? Array.from(new Set(items)) : items;
  return final.slice(0, max);
}

function clampTimeoutSec(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(0, Math.min(3600, Math.round(n)));
}

export function normalizeIdentityTarget(rawTarget = {}, { defaultAdapter = '' } = {}) {
  const src = rawTarget && typeof rawTarget === 'object' ? rawTarget : {};
  const activeHost = getActiveHostId();
  const fallbackId =
    defaultAdapter || (activeHost && activeHost !== 'all' ? activeHost : 'antigravity');
  const adapterObj =
    getHostAdapter(src.adapter, { strict: true }) ||
    getHostAdapter(fallbackId, { strict: true }) ||
    getHostAdapter('');
  const adapterId = adapterObj?.id || 'antigravity';
  const defaultAutoCreate = Boolean(adapterObj?.capabilities?.autoCreateSession);

  const sessionId = typeof src.sessionId === 'string' ? src.sessionId.trim() : '';

  const permRaw = typeof src.permissionMode === 'string' ? src.permissionMode.trim() : '';
  const permissionMode = VALID_PERMISSION_MODES.has(permRaw) ? permRaw : 'dontAsk';

  const sandboxRaw = typeof src.sandbox === 'string' ? src.sandbox.trim() : '';
  const sandbox = VALID_SANDBOX_MODES.has(sandboxRaw) ? sandboxRaw : 'workspace-write';

  const extraArgs = Array.isArray(src.extraArgs)
    ? src.extraArgs.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 30)
    : [];

  const canonical = {
    adapter: adapterId,
    sessionId,
    cwd: typeof src.cwd === 'string' ? src.cwd.trim() : '',
    bin: typeof src.bin === 'string' ? src.bin.trim() : '',
    model: typeof src.model === 'string' ? src.model.trim() : '',
    timeoutSec: clampTimeoutSec(src.timeoutSec),
    autoCreateSession:
      typeof src.autoCreateSession === 'boolean' ? src.autoCreateSession : defaultAutoCreate,
    permissionMode,
    allowedTools: normalizeStringList(src.allowedTools, 30, { deduplicate: true }),
    sandbox,
    approveForMe: Boolean(src.approveForMe),
    trust: Boolean(src.trust),
    skipGitRepoCheck: Boolean(src.skipGitRepoCheck),
    extraArgs,
  };

  return canonical;
}

export function getSafeTargetSummary(target) {
  const norm = normalizeIdentityTarget(target);
  return {
    ...norm,
    allowedTools: [...norm.allowedTools],
    extraArgs: [...norm.extraArgs],
  };
}

function toSafeAdapterSummary(adapter, overrideBin = '') {
  const resolved =
    typeof adapter.resolveBinary === 'function'
      ? adapter.resolveBinary(overrideBin)
      : { bin: overrideBin || adapter.id, found: false, source: 'fallback' };
  return {
    id: adapter.id,
    label: adapter.label || adapter.id,
    description: adapter.description || '',
    deliveryMode: adapter.deliveryMode || adapter.id,
    defaultTimeoutSec: Number(adapter.defaultTimeoutSec || 600),
    sessionEnvVars: Array.isArray(adapter.sessionEnvVars) ? [...adapter.sessionEnvVars] : [],
    capabilities: { ...(adapter.capabilities || {}) },
    bin: String(resolved?.bin || ''),
    found: Boolean(resolved?.found),
    source: String(resolved?.source || 'fallback'),
  };
}

export function resolveHostBinaryForId(hostId, overrideBin = '') {
  const adapter = getHostAdapter(hostId, { strict: true }) || getHostAdapter('');
  if (!adapter) return null;
  return toSafeAdapterSummary(adapter, overrideBin);
}

export function resolveAllHostBinaries(overrides = {}) {
  return listHostAdapters().map((adapter) => {
    const overrideBin =
      overrides && typeof overrides[adapter.id] === 'string' ? overrides[adapter.id] : '';
    return toSafeAdapterSummary(adapter, overrideBin);
  });
}

export function buildMergedUiToolMeta(resourceUri, title = 'Slack') {
  const meta = {
    ui: { resourceUri },
  };
  for (const adapter of listHostAdapters()) {
    if (typeof adapter.buildUiToolMeta !== 'function') continue;
    const fragment = adapter.buildUiToolMeta(resourceUri, title);
    if (!fragment || typeof fragment !== 'object') continue;
    for (const [k, v] of Object.entries(fragment)) {
      if (k === 'ui') continue;
      meta[k] = v;
    }
  }
  return meta;
}

export function buildHostUiToolMeta(hostId, resourceUri, title = 'Slack') {
  const cleanHost = String(hostId || '')
    .trim()
    .toLowerCase();
  if (!cleanHost || cleanHost === 'all') {
    return buildMergedUiToolMeta(resourceUri, title);
  }
  const adapter = getHostAdapter(cleanHost, { strict: true });
  // A host that draws its own pane is offered no MCP App.
  const meta = adapter?.panel === 'native' ? {} : { ui: { resourceUri } };
  if (adapter && typeof adapter.buildUiToolMeta === 'function') {
    const fragment = adapter.buildUiToolMeta(resourceUri, title);
    if (fragment && typeof fragment === 'object') {
      for (const [k, v] of Object.entries(fragment)) {
        if (k === 'ui') continue;
        meta[k] = v;
      }
    }
  }
  return meta;
}

function appendTailBuffer(state, chunk, maxBytes) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  if (buf.length === 0) return;
  state.chunks.push(buf);
  state.total += buf.length;
  while (state.total > maxBytes && state.chunks.length > 0) {
    const excess = state.total - maxBytes;
    const head = state.chunks[0];
    if (head.length <= excess) {
      state.chunks.shift();
      state.total -= head.length;
    } else {
      state.chunks[0] = head.subarray(excess);
      state.total -= excess;
    }
    state.truncated = true;
  }
}

function finalizeTailBuffer(state) {
  const text = Buffer.concat(state.chunks).toString('utf8');
  return state.truncated ? `[truncated]\n${text}` : text;
}

function execAdapterCommand(
  command,
  args = [],
  {
    cwd = undefined,
    stdin = null,
    env = process.env,
    timeoutMs = 30000,
    signal = null,
    onSpawn = null,
    maxBufferBytes = 2 * 1024 * 1024,
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Dispatch aborted before start');
      err.aborted = true;
      err.timedOut = false;
      err.exitCode = null;
      err.stdout = '';
      err.stderr = '';
      reject(err);
      return;
    }

    let child;
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      reject(spawnErr);
      return;
    }

    if (typeof onSpawn === 'function') {
      try {
        onSpawn(child);
      } catch {
        // ignore hook failure
      }
    }

    const outState = { chunks: [], total: 0, truncated: false };
    const errState = { chunks: [], total: 0, truncated: false };

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer = null;
    let killTimer = null;

    const terminateChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 5000);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (Number(timeoutMs) > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, Number(timeoutMs));
      timeoutTimer.unref?.();
    }

    child.stdout?.on('data', (chunk) => appendTailBuffer(outState, chunk, maxBufferBytes));
    child.stderr?.on('data', (chunk) => appendTailBuffer(errState, chunk, maxBufferBytes));

    if (child.stdin) {
      child.stdin.on('error', () => {
        // ignore EPIPE when child exits before consuming stdin
      });
      if (stdin !== null && stdin !== undefined) {
        child.stdin.end(String(stdin));
      } else {
        child.stdin.end();
      }
    }

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      err.stdout = finalizeTailBuffer(outState);
      err.stderr = finalizeTailBuffer(errState);
      err.exitCode = err.exitCode ?? null;
      err.timedOut = timedOut;
      err.aborted = aborted;
      reject(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = finalizeTailBuffer(outState);
      const stderr = finalizeTailBuffer(errState);
      if (code === 0 && !timedOut && !aborted) {
        resolve({ stdout, stderr, exitCode: 0 });
        return;
      }
      const msg = aborted
        ? 'Command aborted'
        : timedOut
          ? `Command timed out after ${timeoutMs}ms`
          : stderr.trim() || stdout.trim() || `Command exited with code ${code}`;
      const err = new Error(msg);
      err.stdout = stdout;
      err.stderr = stderr;
      err.exitCode = code ?? null;
      err.timedOut = timedOut;
      err.aborted = aborted;
      reject(err);
    });
  });
}

export async function dispatchToHostTarget(
  identity,
  item,
  { execFn = null, onSpawn = null, signal = null } = {}
) {
  const target = normalizeIdentityTarget(identity?.target);
  const adapter = getHostAdapter(target.adapter);
  if (!adapter) {
    throw new Error(`No host adapter registered for "${target.adapter}"`);
  }

  if (!target.sessionId && (!target.autoCreateSession || !adapter.capabilities?.autoCreateSession)) {
    const err = new Error(`Missing sessionId for ${adapter.id}`);
    err.code = 'MISSING_SESSION';
    throw err;
  }

  const binInfo = execFn
    ? {
        bin: target.bin || (typeof adapter.resolveBinary === 'function' ? adapter.resolveBinary('').bin : adapter.id),
        found: true,
        source: 'exec_override',
      }
    : typeof adapter.resolveBinary === 'function'
      ? adapter.resolveBinary(target.bin)
      : { bin: target.bin || adapter.id, found: false, source: 'fallback' };

  if (!binInfo.found) {
    const err = new Error(`Host CLI not found for adapter "${adapter.id}" (${binInfo.bin})`);
    err.code = 'BINARY_NOT_FOUND';
    throw err;
  }

  const dispatchEnv = {
    ...process.env,
    SLACK_SIDEBAR_HOST: adapter.id,
    SLACK_SIDEBAR_POLL_MODE: 'disabled',
    SLACK_SIDEBAR_DISPATCH: '1',
  };
  if (target.sessionId && !target.cwd && adapter.resolveSessionCwd) {
    target.cwd = await adapter.resolveSessionCwd(binInfo.bin, target.sessionId, {
      env: dispatchEnv, signal,
    });
  }

  const inv = adapter.buildInvocation(
    { ...identity, target },
    item,
    { bin: binInfo.bin }
  );

  const timeoutMs =
    inv.timeoutMs ||
    (target.timeoutSec > 0
      ? target.timeoutSec * 1000
      : Number(adapter.defaultTimeoutSec || 600) * 1000);

  const childEnv = {
    ...dispatchEnv,
    ...(inv.env && typeof inv.env === 'object' ? inv.env : {}),
  };

  let result;
  const options = { cwd: inv.cwd, stdin: inv.stdin, env: childEnv };
  try {
    result = execFn
      ? await execFn(inv.command, inv.args, { ...options, timeout: timeoutMs })
      : await execAdapterCommand(inv.command, inv.args, { ...options, timeoutMs, signal, onSpawn });
  } catch (err) {
    if (!adapter.recoverDispatch) throw err;
    return adapter.recoverDispatch(err, { bin: inv.command, target, item, env: childEnv, signal });
  }

  const parsed =
    typeof adapter.parseOutput === 'function'
      ? adapter.parseOutput(result?.stdout || '', result?.stderr || '', target.sessionId)
      : { sessionId: '', detail: String(result?.stdout || result?.stderr || 'dispatched').trim() };

  return {
    adapterId: adapter.id,
    deliveryMode: adapter.deliveryMode || adapter.id,
    sessionId: parsed.sessionId || target.sessionId || '',
    detail: parsed.detail || `dispatched via ${adapter.id}`,
  };
}
