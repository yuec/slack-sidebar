// Types of what the server sends: inferred from the panel protocol, the one
// definition both sides share (src/protocol/panel.mjs). Types of the panel's
// own state follow at the end.
import type { z } from 'zod';
import type * as Protocol from '../protocol/panel.mjs';

export type IdentityKind = z.infer<typeof Protocol.identityKind>;
export type IdentityStage = z.infer<typeof Protocol.identityStage>;
export type ListenScope = z.infer<typeof Protocol.listenScope>;
export type HostPermissionMode = z.infer<typeof Protocol.hostPermissionMode>;
export type HostSandboxMode = z.infer<typeof Protocol.hostSandboxMode>;
export type IdentityTarget = z.infer<typeof Protocol.identityTarget>;
export type HostAdapterCapabilities = z.infer<typeof Protocol.hostAdapterCapabilities>;
export type HostAdapterInfo = z.infer<typeof Protocol.hostAdapterInfo>;
export type HostProfile = z.infer<typeof Protocol.hostProfile>;
export type SlackChannel = z.infer<typeof Protocol.slackChannel>;
export type SlackUser = z.infer<typeof Protocol.slackUser>;
export type SlackReaction = z.infer<typeof Protocol.slackReaction>;
export type SlackMessage = z.infer<typeof Protocol.slackMessage>;
export type PublicChannelOption = z.infer<typeof Protocol.publicChannelOption>;
export type SearchResultMessage = z.infer<typeof Protocol.searchResultMessage>;
export type SelfIdentity = z.infer<typeof Protocol.selfIdentity>;
export type ActiveView = z.infer<typeof Protocol.activeView>;
export type AuthNotice = z.infer<typeof Protocol.authNotice>;
export type IdentityLease = z.infer<typeof Protocol.identityLease>;
export type IdentityWakeupConfig = z.infer<typeof Protocol.identityWakeupConfig>;
export type SafeIdentity = z.infer<typeof Protocol.safeIdentity>;
export type SafeAppFactory = z.infer<typeof Protocol.safeAppFactory>;
export type AgentApiInfo = z.infer<typeof Protocol.agentApiInfo>;
export type SidecarHealth = z.infer<typeof Protocol.sidecarHealth>;
export type OAuthAccountSummary = z.infer<typeof Protocol.oauthAccountSummary>;
export type OAuthStatus = z.infer<typeof Protocol.oauthStatus>;
export type SafeConfig = z.infer<typeof Protocol.safeConfig>;
export type ConfigSchemaField = z.infer<typeof Protocol.configSchemaField>;
export type CapabilitiesCatalog = z.infer<typeof Protocol.capabilitiesCatalog>;
export type InboxItem = z.infer<typeof Protocol.inboxItem>;
export type PendingWakeup = z.infer<typeof Protocol.pendingWakeup>;
export type UiPayload = z.infer<typeof Protocol.panelPayload>;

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
