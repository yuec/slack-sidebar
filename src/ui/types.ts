export interface SlackChannel {
  id: string;
  name: string;
  kind: 'public_channel' | 'private_channel' | 'im' | 'mpim' | string;
  topic?: string;
  is_member?: boolean | number;
  unread_count: number;
  watched?: boolean | number;
  last_ts?: string;
}

export interface SlackUser {
  id: string;
  name?: string;
  display_name?: string;
  real_name?: string;
  avatar?: string;
  is_bot?: boolean | number;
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

export interface SearchResultMessage extends SlackMessage {
  channel_name?: string;
  permalink?: string;
}

export interface SelfIdentity {
  userId?: string;
  name?: string;
  displayName?: string;
  realName?: string;
}

export interface ActiveView {
  channelId: string | null;
  threadTs: string | null;
}

export interface AuthNotice {
  message?: string;
  code?: string;
  at?: number;
}

export interface SidecarHealth {
  pid?: number;
  status?: string;
  running?: boolean;
  mode?: string;
  userPollerActive?: boolean;
  selfUserId?: string;
  selfName?: string;
  tokenExpiresAt?: number;
  authNotice?: AuthNotice | null;
  lastEventAt?: number;
  lastError?: string;
  updatedAt?: number;
  stale?: boolean;
}

export interface OAuthStatus {
  status: 'idle' | 'waiting' | 'exchanging' | 'succeeded' | 'failed' | 'expired' | 'cancelled' | string;
  authorizeUrl?: string;
  error?: string;
  userId?: string;
  userName?: string;
  teamName?: string;
}

export interface WakeupConfig {
  enabled?: boolean;
  mode?: 'active-pane' | 'send-message' | 'new-conversation' | string;
  targetConversationId?: string;
  triggerOnSelfMention?: boolean;
  triggerOnDirectMessage?: boolean;
  triggerOnAllMessages?: boolean;
  triggerKeywords?: string[];
  watchedChannelsOnly?: boolean;
  activeChannelOnly?: boolean;
  cooldownSec?: number;
}

export interface SafeConfig {
  demoMode: boolean;
  pollIntervalSec: number;
  teamName?: string;
  hasUserToken: boolean;
  userTokenMasked?: string;
  hasRefreshToken: boolean;
  refreshTokenMasked?: string;
  tokenExpiresAt?: number;
  wakeup: WakeupConfig;
}

export interface ConfigSchemaField {
  key: string;
  type?: string;
  defaultValue?: unknown;
  env?: string;
  secret?: boolean;
  description?: string;
}

export interface CapabilitiesCatalog {
  tools?: Array<{ name: string; title: string; description: string }>;
  resources?: Array<{ uri: string; mimeType: string; description: string }>;
  sidecarFeatures?: string[];
}

export interface WakeupLogEntry {
  id?: number;
  channel_id: string;
  ts?: string;
  matched_rule: string;
  command_mode: string;
  status: string;
  detail?: string;
  created_at: number;
}

export interface PendingWakeup {
  channelId: string;
  ts: string;
  threadTs: string | null;
  replyThreadTs: string;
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
  changed?: boolean;
  pluginVersion?: string;
  channels?: SlackChannel[];
  users?: SlackUser[];
  activeView?: ActiveView;
  activeChannel?: SlackChannel | null;
  messages?: SlackMessage[];
  threadMessages?: SlackMessage[];
  latestChannelTs?: string;
  selfIdentity?: SelfIdentity | null;
  sidecar?: SidecarHealth;
  oauthStatus?: OAuthStatus;
  authNotice?: AuthNotice | null;
  config?: SafeConfig;
  configSchema?: ConfigSchemaField[];
  capabilities?: CapabilitiesCatalog;
  wakeupLogs?: WakeupLogEntry[];
  pendingWakeups?: PendingWakeup[];
  syncError?: string;
  syncWarning?: string;
  rateLimited?: boolean;
  synced?: boolean;
  seq?: number;
  deleted?: boolean;
  claimed?: boolean;
  results?: SearchResultMessage[];
  usedSlackApi?: boolean;
  apiError?: string;
  query?: string;
}
