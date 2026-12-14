import { AsyncLocalStorage } from 'node:async_hooks';
import { createOAuthSessionManager } from '../shared/oauth.mjs';

// Codex multiplexes requests. Claude Code starts a stdio server with a session
// ID in its environment. These identifiers belong to different namespaces.
const requests = new AsyncLocalStorage();

export function threadAdapter(host) {
  return host === 'claude-code' || host === 'claude-desktop' ? host : 'codex';
}

export function withToolContext(host, args, extra, run) {
  const adapter = threadAdapter(host);
  const id = host === 'claude-desktop' ? extra.desktopSessionId :
    host === 'claude-code' ? process.env.CLAUDE_CODE_SESSION_ID :
    host === 'codex' || host === 'all' ? extra?._meta?.threadId : '';
  const threadId = typeof id === 'string' ? id.trim() : '';
  const key = threadId ? `${adapter}:${threadId}` : `pane:${args?.paneId || ''}`;
  return requests.run({ threadId, adapter, key }, run);
}

export function currentThread() {
  return requests.getStore()?.threadId || '';
}

export function belongsToThread(identity, id = currentThread()) {
  return Boolean(id && identity?.target?.adapter === requests.getStore()?.adapter && identity.target.sessionId === id);
}

export function threadIdentity(cfg) {
  const id = currentThread();
  return id ? cfg.identities.find((item) => belongsToThread(item, id)) : undefined;
}

export function createScopedOAuth(onAuthorized) {
  const sessions = new Map();
  const idle = { status: 'idle', authorizeUrl: '', account: null };
  const current = () => sessions.get(requests.getStore()?.key);
  return {
    getStatus: () => current()?.getStatus() ?? idle,
    cancel: () => current()?.cancel() ?? idle,
    async start(options) {
      const { key, threadId } = requests.getStore();
      const previous = current();
      if (previous?.getStatus().status === 'exchanging') {
        throw new Error('正在完成授权，请稍后再试。');
      }
      previous?.cancel();
      // Capture the initiator here. A browser callback is a separate HTTP request.
      const manager = createOAuthSessionManager({
        onAuthorized: (data) => onAuthorized(data, threadId, () =>
          sessions.get(key) === manager && manager.getStatus().status === 'exchanging'
        ),
      });
      sessions.set(key, manager);
      try {
        const status = await manager.start(options);
        if (current() !== manager || manager.getStatus().status === 'cancelled') {
          throw new Error('本次授权已取消。');
        }
        const cleanup = setTimeout(() => {
          if (sessions.get(key) === manager) sessions.delete(key);
        }, Math.max(0, status.expiresAt - Date.now()) + 5 * 60_000);
        cleanup.unref();
        return status;
      } catch (err) {
        manager.cancel();
        if (current() === manager) sessions.delete(key);
        throw err;
      }
    },
    close() {
      for (const manager of sessions.values()) manager.cancel();
      sessions.clear();
    },
  };
}
