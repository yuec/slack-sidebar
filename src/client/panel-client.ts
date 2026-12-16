// What both Slack panels share: the React MCP App (src/ui) and the Claude Code
// native pane (plugins/claude/slack-sidebar/hooks/pane.tsx).
//
// Plain TypeScript with no imports at run time: the native pane runs where
// there is no Node and no DOM, and imports this file from its own package,
// where the build copies it.
import type { HostAdapterInfo, PanelPayload, PanelTool, PanelToolArgs, SafeIdentity } from './protocol';

export type { PanelPayload, PanelTool, PanelToolArgs } from './protocol';

// The name both panels show, as every host does (APP_TITLE in
// src/hosts/registry.mjs; scripts/build-plugin.mjs checks they match).
export const APP_TITLE = 'Slack Sidebar App';

// How a panel reaches the server. Each panel brings its own transport (the
// MCP App host, or a child MCP process); the names and arguments are checked
// against the server's own tool list.
export type PanelCall<Options = never> = <T extends PanelTool>(
  name: T,
  args: PanelToolArgs[T],
  options?: Options,
) => Promise<PanelPayload | undefined>;

// What one message may carry from a panel, as src/shared/outgoing-files.mjs
// checks it again.
export const MAX_PANEL_FILES = 10;
export const MAX_PANEL_BYTES = 10 * 1024 * 1024;

// OAuth is under way: the browser page is open, or Slack's answer is being
// exchanged for a token.
export function isOAuthPending(status: string | undefined | null): boolean {
  return status === 'waiting' || status === 'exchanging';
}

// Which Slack credential a pasted value is. The App Factory takes a config
// refresh token (xoxe-1-) or a config access token (xoxe.xoxp-); a Bot token
// (xoxb-) binds an existing Bot.
export type SlackTokenKind = 'refresh' | 'access' | 'bot' | 'invalid';

export function classifySlackToken(text: string): SlackTokenKind {
  const clean = String(text || '').trim();
  if (clean.startsWith('xoxe-1-')) return 'refresh';
  if (clean.startsWith('xoxe.xoxp-')) return 'access';
  if (clean.startsWith('xoxb-')) return 'bot';
  return 'invalid';
}

// A wakeup still reaches the identity's conversation with no panel open: the
// CLI of the host it targets is installed, and it has a session or may start
// one. The poller's dispatch asks the same.
export function wakesInBackground(
  identity: Pick<SafeIdentity, 'target'> | null | undefined,
  hostAdapters: readonly HostAdapterInfo[],
): boolean {
  const target = identity?.target;
  if (!target) return false;
  const adapter = hostAdapters.find((a) => a.id === target.adapter);
  if (!adapter?.found) return false;
  return Boolean(target.sessionId || (target.autoCreateSession && adapter.capabilities?.autoCreateSession));
}
