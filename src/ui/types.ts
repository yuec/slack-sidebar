// Types of what the server sends, generated from the panel protocol
// (src/protocol/panel.mjs) into src/client/protocol.d.ts, which the Claude Code
// native pane uses too. Types of the panel's own state follow at the end.
export type {
  ActiveView,
  AuthNotice,
  CapabilitiesCatalog,
  ConfigSchemaField,
  HostAdapterCapabilities,
  HostAdapterInfo,
  HostOption,
  HostProfile,
  IdentityKind,
  IdentityLease,
  IdentityStage,
  IdentityTarget,
  IdentityWakeupConfig,
  InboxItem,
  ListenScope,
  OAuthAccountSummary,
  OAuthStatus,
  PendingWakeup,
  PublicChannelOption,
  SafeAppFactory,
  SafeConfig,
  SafeIdentity,
  SearchResultMessage,
  SelfIdentity,
  SidecarHealth,
  SlackChannel,
  SlackFile,
  SlackMessage,
  SlackReaction,
  SlackUser,
  PanelPayload as UiPayload,
} from '../client/protocol';

// The panel's own state.

export interface QuoteItem {
  ts: string;
  user_id?: string;
  user_name: string;
  text: string;
}

export type HostCapabilities = {
  openLinks?: unknown;
  updateModelContext?: unknown;
  message?: unknown;
  [key: string]: unknown;
} | null;
