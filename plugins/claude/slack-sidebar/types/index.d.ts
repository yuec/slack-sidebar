// State contract of the Slack pane mod (hooks/pane.tsx). Change the atom's
// shape tag in pane.tsx whenever a field here changes, so a stored value of an
// earlier shape is declined instead of misread.

export type PaneIdentity = {
  id: string;
  label: string;
  kind: 'bot' | 'user';
  isInUseElsewhere: boolean;
  // What Slack said went wrong with its token, empty when nothing did.
  authNotice: string;
  // A human account or a Bot the factory created can authorize again.
  canReauth: boolean;
};

export type PaneChannel = {
  id: string;
  label: string;
  unread: number;
};

export type PaneMessage = {
  ts: string;
  author: string;
  time: string;
  text: string;
  replies: number;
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
};

declare module 'claude-code' {
  interface PluginState {
    'slack-sidebar': { view: Shaped<PaneView> };
  }
}
