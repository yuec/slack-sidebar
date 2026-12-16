// State contract of the Slack pane mod (hooks/pane.tsx). Change the atom's
// shape tag in pane.tsx whenever a field here changes, so a stored value of an
// earlier shape is declined instead of misread.

// What a Bot added by its token is not allowed to do: src/shared/bot-scopes.mjs
// says what each step means.
export type PaneScopeGap = {
  missing: string[];
  uses: string[];
  step: 'found' | 'allow' | 'token' | 'reinstall' | 'manual';
  note: string;
  pageUrl: string;
};

export type PaneIdentity = {
  id: string;
  label: string;
  // The Slack name without the @, and the workspace, drawn apart.
  name: string;
  team: string;
  kind: 'bot' | 'user';
  isInUseElsewhere: boolean;
  // What Slack said went wrong with its token, empty when nothing did.
  authNotice: string;
  // A human account or a Bot the factory created can authorize again.
  canReauth: boolean;
  // null when its token lacks nothing, or was never checked.
  scopeGap: PaneScopeGap | null;
};

export type PaneChannel = {
  id: string;
  label: string;
  unread: number;
  // A muted channel wakes nobody; a watched (starred) one is always heard.
  isMuted: boolean;
  isWatched: boolean;
};

// The bound identity's wakeup and listening settings, and the global poll
// interval: what the settings screen shows and saves.
export type PaneSettings = {
  displayName: string;
  // Comma separated, as typed.
  aliases: string;
  keywords: string;
  listenScope: 'all_joined' | 'active_only';
  wakeEnabled: boolean;
  onMention: boolean;
  onDirectMessage: boolean;
  onAllMessages: boolean;
  maxHops: number;
  cooldownSec: number;
  pollSec: number;
};

// A file attached to a message.
export type PaneFile = {
  id: string;
  name: string;
  // Its size, or why Slack will not serve it.
  detail: string;
  // Opens the file in Slack, in the system browser; empty when there is none.
  permalink: string;
  // An image Slack serves: the pane asks for its thumbnail.
  isImage: boolean;
  // The original's pixels, 0 when Slack did not say.
  width: number;
  height: number;
};

export type PaneMessage = {
  ts: string;
  author: string;
  // Who wrote it, stable across renames: groups messages and colors avatars.
  authorId: string;
  time: string;
  // Empty when the message is its files alone.
  text: string;
  replies: number;
  files: PaneFile[];
};

export type PaneOAuth = {
  status: string;
  error: string;
  url: string;
};

// The Slack App configuration token that lets the plugin create Bots.
export type PaneFactory = {
  isReady: boolean;
  masked: string;
  notice: string;
};

// A public channel a bound identity can join.
export type PanePublicChannel = {
  id: string;
  label: string;
  isMember: boolean;
};

// A Bot name the pool already holds, waiting for the person to reuse or
// create anyway.
export type PaneDuplicate = {
  name: string;
  existing: PaneIdentity | null;
};

export type PaneView = {
  phase: 'closed' | 'connecting' | 'ready' | 'failed';
  stage: 'unbound' | 'wait_channel' | 'active';
  bound: PaneIdentity | null;
  identities: PaneIdentity[];
  channels: PaneChannel[];
  channelId: string | null;
  threadTs: string | null;
  messages: PaneMessage[];
  threadMessages: PaneMessage[];
  oauth: PaneOAuth;
  factory: PaneFactory;
  duplicate: PaneDuplicate | null;
  // null until the list was asked for.
  publicChannels: PanePublicChannel[] | null;
  joinHint: string;
  conflictId: string | null;
  notice: string;
  error: string;
  busy: boolean;
  sent: number;
  // Bumped after each token or name submit: a new key empties the field.
  formKey: number;
  // Whether the pane is open; the band above the prompt offers to open it.
  isPaneOpen: boolean;
  // Which screen the pane shows: the conversation, the settings, or step 3
  // of setup, where a newly bound identity picks or joins its channel.
  screen: 'main' | 'settings' | 'channels';
  // Step 2 of setup: create a Bot, or bring in one that exists. null follows
  // the pool: import when it holds an identity, create when it is empty.
  addMode: 'create' | 'import' | null;
  settings: PaneSettings;
  // True after the first press of "unbind", until it is confirmed or dropped.
  isConfirmingUnbind: boolean;
  // The channel whose leaving waits for a confirmation, or null.
  leavingId: string | null;
  // Why the last try to leave did not, empty when it did or none was made.
  leaveHint: string;
  // True when that try lacked the scope, so the settings offer to get it.
  leaveNeedsAuth: boolean;
  // Whether the conversation shows what the Bot's token lacks; the settings and
  // step 3 always do.
  isScopeOpen: boolean;
};

declare module 'claude-code' {
  interface PluginState {
    // previews counts the thumbnails loaded: the pane holds their bytes in
    // memory and redraws when it changes.
    'slack-sidebar': { view: Shaped<PaneView>; previews: number };
  }
}
