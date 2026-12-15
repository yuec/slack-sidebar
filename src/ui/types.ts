export type IdentityKind = 'bot' | 'user';
export type IdentityStage = 'unbound' | 'wait_channel' | 'active';
export type ListenScope = 'all_joined' | 'active_only';
export type HostPermissionMode =
  | 'dontAsk'
  | 'acceptEdits'
  | 'plan'
  | 'default'
  | 'bypassPermissions';
export type HostSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface IdentityTarget {
  adapter: string;
  sessionId: string;
  cwd: string;
  bin: string;
  model: string;
  timeoutSec: number;
  autoCreateSession: boolean;
  permissionMode: HostPermissionMode;
  allowedTools: string[];
  sandbox: HostSandboxMode;
  approveForMe: boolean;
  trust: boolean;
  skipGitRepoCheck: boolean;
  extraArgs: string[];
}

export interface HostAdapterCapabilities {
  livePane?: boolean;
  autoCreateSession?: boolean;
  customCwd?: boolean;
  permissionMode?: boolean;
  sandbox?: boolean;
  approveForMe?: boolean;
  trust?: boolean;
  skipGitRepoCheck?: boolean;
  model?: boolean;
  allowedTools?: boolean;
}

export interface HostAdapterInfo {
  id: string;
  label: string;
  description?: string;
  deliveryMode?: string;
  defaultTimeoutSec?: number;
  sessionEnvVars?: string[];
  capabilities?: HostAdapterCapabilities;
  bin: string;
  found: boolean;
  source: string;
}

export interface SlackChannel {
  id: string;
  name: string;
  kind: 'public_channel' | 'private_channel' | 'im' | 'mpim' | string;
  topic?: string;
  is_member?: boolean | number;
  unread_count: number;
  watched?: boolean | number;
  muted?: boolean | number;
  team_id?: string;
  last_ts?: string;
}

export interface SlackUser {
  id: string;
  name?: string;
  display_name?: string;
  real_name?: string;
  avatar?: string;
  is_bot?: boolean | number;
  aliases?: string[];
  updated_at?: number;
}

export interface SlackReaction {
  name: string;
  count: number;
}

export interface SlackMessage {
  channel_id: string;
  ts: string;
  thread_ts?: string | null;
  user_id?: string;
  user_name?: string;
  text: string;
  reply_count?: number;
  reactions?: SlackReaction[];
  source?: string;
  raw_json?: string;
}

export interface PublicChannelOption {
  id: string;
  name: string;
  topic?: string;
  numMembers?: number;
  isMember: boolean;
}

export interface SearchResultMessage extends SlackMessage {
  channel_name?: string;
  permalink?: string;
}

export interface SelfIdentity {
  userId?: string;
  botId?: string;
  name?: string;
  displayName?: string;
  handle?: string;
  realName?: string;
}

export interface ActiveView {
  channelId: string | null;
  threadTs: string | null;
}

export interface AuthNotice {
  message?: string;
  code?: string;
  updatedAt?: number;
}

export interface IdentityLease {
  identity_id: string;
  pane_id: string;
  active_channel_id?: string | null;
  active_thread_ts?: string | null;
  last_seen_at: number;
  active: boolean;
}

export interface IdentityWakeupConfig {
  enabled: boolean;
  triggerOnMention: boolean;
  triggerOnDirectMessage: boolean;
  triggerOnAllMessages: boolean;
  triggerKeywords: string[];
  maxAutomatedHops: number;
  cooldownSec: number;
  autoHandshake: boolean;
}

export interface SafeIdentity {
  id: string;
  kind: IdentityKind;
  name: string;
  handle: string;
  aliases: string[];
  teamId: string;
  teamName: string;
  userId: string;
  botId: string;
  appId: string;
  hasClientCredentials: boolean;
  hasAccessToken: boolean;
  accessTokenMasked: string;
  hasRefreshToken: boolean;
  refreshTokenMasked: string;
  tokenExpiresAt: number;
  enabled: boolean;
  listenScope: ListenScope;
  boundConversationAt: number;
  target: IdentityTarget;
  canRemoteSearch: boolean;
  wakeup: IdentityWakeupConfig;
  createdAt: number;
  updatedAt: number;
  lease?: IdentityLease | null;
  authNotice?: AuthNotice | null;
  channelCount?: number;
  unmutedChannelCount?: number;
  pendingInboxCount?: number;
}

export interface SafeAppFactory {
  configured: boolean;
  hasConfigToken: boolean;
  configTokenMasked: string;
  hasRefreshToken: boolean;
  refreshTokenMasked: string;
  expiresAt: number;
  teamId: string;
  userId: string;
  authNotice?: AuthNotice | null;
}

export interface AgentApiInfo {
  bin: string;
  found: boolean;
  source: string;
}

export interface SidecarHealth {
  pid?: number;
  status?: string;
  running?: boolean;
  mode?: string;
  userPollerActive?: boolean;
  identityCount?: number;
  activeIdentityCount?: number;
  activeChannelCount?: number;
  agentApi?: AgentApiInfo;
  hostAdapters?: HostAdapterInfo[];
  lastEventAt?: number;
  lastError?: string;
  updatedAt?: number;
  stale?: boolean;
}

export interface OAuthAccountSummary {
  identityId?: string;
  kind?: IdentityKind;
  name?: string;
  userId?: string;
  botId?: string;
  teamName?: string;
  teamId?: string;
}

export interface OAuthStatus {
  status: 'idle' | 'waiting' | 'exchanging' | 'succeeded' | 'failed' | 'expired' | 'cancelled' | string;
  kind?: IdentityKind;
  paneId?: string;
  requestedName?: string;
  appId?: string;
  authorizeUrl?: string;
  redirectUri?: string;
  localCallbackUrl?: string;
  port?: number;
  error?: string;
  account?: OAuthAccountSummary | null;
  expiresAt?: number;
  updatedAt?: number;
}

export interface SafeConfig {
  schemaVersion: number;
  pollIntervalSec: number;
  identities: SafeIdentity[];
  appFactory: SafeAppFactory;
}

export interface ConfigSchemaField {
  key: string;
  type?: string;
  default?: unknown;
  defaultValue?: unknown;
  env?: string;
  secret?: boolean;
  editableByModel?: boolean;
  description?: string;
}

export interface CapabilitiesCatalog {
  tools?: Array<{ name: string; title: string; description: string }>;
  resources?: Array<{ uri: string; mimeType: string; description: string }>;
  sidecarFeatures?: string[];
}

export interface InboxItem {
  id: number;
  identity_id: string;
  channel_id: string;
  ts: string;
  thread_ts?: string | null;
  sender_name?: string;
  matched_rule: string;
  prompt: string;
  status: string;
  delivery_mode?: string;
  target_conversation_id?: string;
  detail?: string;
  created_at: number;
  updated_at: number;
}

export interface PendingWakeup {
  id: number;
  identityId: string;
  channelId: string;
  ts: string;
  threadTs: string | null;
  senderName?: string;
  matchedRule: string;
  prompt: string;
}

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

export interface UiPayload {
  currentThreadId?: string;
  changed?: boolean;
  stage?: IdentityStage;
  pluginVersion?: string;
  boundIdentity?: SafeIdentity | null;
  identities?: SafeIdentity[];
  channels?: SlackChannel[];
  users?: SlackUser[];
  activeView?: ActiveView;
  activeChannel?: SlackChannel | null;
  messages?: SlackMessage[];
  threadMessages?: SlackMessage[];
  latestChannelTs?: string;
  selfIdentity?: SelfIdentity | null;
  inboxItems?: InboxItem[];
  pendingWakeups?: PendingWakeup[];
  blockedThreads?: InboxItem[];
  authNotice?: AuthNotice | null;
  appFactory?: SafeAppFactory;
  sidecar?: SidecarHealth;
  agentApi?: AgentApiInfo;
  activeHostId?: string;
  pollMode?: string;
  hostProfile?: HostProfile;
  hostAdapters?: HostAdapterInfo[];
  oauthStatus?: OAuthStatus;
  config?: SafeConfig;
  configSchema?: ConfigSchemaField[];
  capabilities?: CapabilitiesCatalog;
  syncError?: string;
  syncWarning?: string;
  rateLimited?: boolean;
  synced?: boolean;
  seq?: number;
  claimed?: boolean;
  bound?: boolean;
  duplicate?: boolean;
  existingIdentity?: SafeIdentity | null;
  conflict?: IdentityLease | null;
  leaseLost?: boolean;
  leaseHolder?: IdentityLease | null;
  handshakePrompt?: string;
  prompt?: string;
  yaml?: string;
  createAppUrl?: string;
  results?: SearchResultMessage[];
  publicChannels?: PublicChannelOption[];
  publicChannelsError?: string;
  joined?: boolean;
  missingScope?: boolean;
  inviteCommand?: string;
  usedSlackApi?: boolean;
  apiError?: string;
  query?: string;
}

// What the panel needs to know about the host it runs in.
export interface HostProfile {
  opensSystemBrowser: boolean;
  // The adapter that a conversation-bound identity targets.
  threadAdapter: string;
}
