// The panel protocol: what the server returns to the Slack panels.
//
// One definition for both sides. The React panel's types are inferred from
// these schemas (src/ui/types.ts), and the server checks every panel result
// against them when SLACK_SIDEBAR_CHECK_PROTOCOL=1 (the test suites set it).
// Objects the server builds are strict: a field not declared here fails the
// check. Rows that come straight from SQLite may carry more columns.
import { z } from 'zod';
import { listTargetOptions } from '../hosts/index.mjs';

// The JSDoc templates keep each field's type for the panel's inferred types.
/** @template {import('zod').ZodRawShape} T @param {T} shape */
const strict = (shape) => z.object(shape).strict();
/** @template {import('zod').ZodRawShape} T @param {T} shape */
const row = (shape) => z.object(shape).passthrough();
const flag = z.union([z.boolean(), z.number()]);

export const identityKind = z.enum(['bot', 'user']);
export const identityStage = z.enum(['unbound', 'wait_channel', 'active']);
export const listenScope = z.enum(['all_joined', 'active_only']);
/** @param {{ type: string, values?: { value: string }[] }} spec */
function optionSchema(spec, input = false) {
  switch (spec.type) {
    case 'enum': {
      const [first, ...rest] = (spec.values || []).map((v) => v.value);
      return z.enum([first, ...rest]);
    }
    case 'boolean': return z.boolean();
    // A panel or the CLI may send a list as comma-separated text.
    case 'list': return input ? z.union([z.array(z.string()), z.string()]) : z.array(z.string());
    default: return z.string();
  }
}

// The options a panel may send to change a target, all optional.
export function targetOptionInputs() {
  return Object.fromEntries(listTargetOptions().map(({ key, spec }) => [key, optionSchema(spec, true).optional()]));
}

// A target's own fields, then every delivery option a host profile declares
// (src/hosts): a host's new option reaches the panel's types from there.
export const identityTarget = strict({
  adapter: z.string(),
  sessionId: z.string(),
  cwd: z.string(),
  bin: z.string(),
  timeoutSec: z.number(),
  autoCreateSession: z.boolean(),
  extraArgs: z.array(z.string()),
  ...Object.fromEntries(listTargetOptions().map(({ key, spec }) => [key, optionSchema(spec)])),
});

export const hostAdapterCapabilities = row({
  livePane: z.boolean().optional(),
  autoCreateSession: z.boolean().optional(),
  customCwd: z.boolean().optional(),
  backgroundWhenBound: z.boolean().optional(),
});

export const hostOptionType = z.enum(['enum', 'boolean', 'list', 'text']);

export const hostOptionValue = strict({ value: z.string(), label: z.string() });

// A delivery option as the settings panel draws it.
export const hostOption = strict({
  key: z.string(),
  type: hostOptionType,
  label: z.string(),
  default: z.union([z.string(), z.boolean(), z.array(z.string())]),
  values: z.array(hostOptionValue).optional(),
  placeholder: z.string().optional(),
  panel: z.boolean(),
});

export const hostAdapterInfo = strict({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  deliveryMode: z.string().optional(),
  defaultTimeoutSec: z.number().optional(),
  sessionEnvVars: z.array(z.string()).optional(),
  capabilities: hostAdapterCapabilities.optional(),
  options: z.array(hostOption),
  bin: z.string(),
  found: z.boolean(),
  source: z.string(),
});

// What the panel needs to know about the host it runs in.
export const hostProfile = strict({
  opensSystemBrowser: z.boolean(),
  // The adapter that a conversation-bound identity targets.
  threadAdapter: z.string(),
});

export const slackChannel = row({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  topic: z.string().optional(),
  is_member: flag.optional(),
  unread_count: z.number(),
  watched: flag.optional(),
  muted: flag.optional(),
  team_id: z.string().optional(),
  last_ts: z.string().optional(),
});

export const slackUser = row({
  id: z.string(),
  name: z.string().optional(),
  display_name: z.string().optional(),
  real_name: z.string().optional(),
  avatar: z.string().optional(),
  is_bot: flag.optional(),
  aliases: z.array(z.string()).optional(),
  updated_at: z.number().optional(),
});

export const slackReaction = row({
  name: z.string(),
  count: z.number(),
});

// A file attached to a message (src/shared/slack-files.mjs summarizeFile).
export const slackFile = row({
  id: z.string(),
  name: z.string(),
  mimetype: z.string(),
  filetype: z.string().optional(),
  size: z.number(),
  permalink: z.string().optional(),
  is_image: z.boolean().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  // Why Slack will not serve it: hidden_by_limit, deleted, external.
  unavailable: z.string().optional(),
});

// A thumbnail for the panel, base64 (app_get_file_preview).
export const filePreview = strict({
  fileId: z.string(),
  mimetype: z.string(),
  data: z.string(),
});

export const slackMessage = row({
  channel_id: z.string(),
  ts: z.string(),
  thread_ts: z.string().nullish(),
  user_id: z.string().optional(),
  user_name: z.string().optional(),
  text: z.string(),
  reply_count: z.number().optional(),
  reactions: z.array(slackReaction).optional(),
  source: z.string().optional(),
  raw_json: z.string().optional(),
  files: z.array(slackFile).optional(),
});

export const publicChannelOption = row({
  id: z.string(),
  name: z.string(),
  topic: z.string().optional(),
  numMembers: z.number().optional(),
  isMember: z.boolean(),
});

export const searchResultMessage = slackMessage.extend({
  channel_name: z.string().optional(),
  permalink: z.string().optional(),
});

export const selfIdentity = strict({
  userId: z.string().optional(),
  botId: z.string().optional(),
  name: z.string().optional(),
  displayName: z.string().optional(),
  handle: z.string().optional(),
  realName: z.string().optional(),
});

// Also read back from the last-view row, which carries more columns.
export const activeView = row({
  channelId: z.string().nullable(),
  threadTs: z.string().nullable(),
});

export const authNotice = row({
  message: z.string().optional(),
  code: z.string().optional(),
  updatedAt: z.number().optional(),
});

export const identityLease = row({
  identity_id: z.string(),
  pane_id: z.string(),
  active_channel_id: z.string().nullish(),
  active_thread_ts: z.string().nullish(),
  last_seen_at: z.number(),
  active: z.boolean(),
});

export const identityWakeupConfig = strict({
  enabled: z.boolean(),
  triggerOnMention: z.boolean(),
  triggerOnDirectMessage: z.boolean(),
  triggerOnAllMessages: z.boolean(),
  triggerKeywords: z.array(z.string()),
  maxAutomatedHops: z.number(),
  cooldownSec: z.number(),
  autoHandshake: z.boolean(),
});

// What a Bot added by its token is not allowed to do (src/shared/bot-scopes.mjs).
export const scopeGap = strict({
  // The Slack scopes its token lacks, and what they are for, in words.
  missing: z.array(z.string()),
  uses: z.array(z.string()),
  // found: nothing done yet. allow: the person allows the manager app, which
  // does the rest. token: it takes a configuration token first. reinstall: its
  // app has the scopes and the person installs it again. manual: the person
  // adds the scopes to the app too.
  step: z.enum(['found', 'allow', 'token', 'reinstall', 'manual']),
  note: z.string(),
  // The Slack page to do it on; empty where there is none.
  pageUrl: z.string(),
});

export const safeIdentity = strict({
  id: z.string(),
  kind: identityKind,
  name: z.string(),
  handle: z.string(),
  aliases: z.array(z.string()),
  teamId: z.string(),
  teamName: z.string(),
  userId: z.string(),
  botId: z.string(),
  appId: z.string(),
  hasClientCredentials: z.boolean(),
  hasAccessToken: z.boolean(),
  accessTokenMasked: z.string(),
  hasRefreshToken: z.boolean(),
  refreshTokenMasked: z.string(),
  tokenExpiresAt: z.number(),
  enabled: z.boolean(),
  listenScope,
  boundConversationAt: z.number(),
  target: identityTarget,
  canRemoteSearch: z.boolean(),
  wakeup: identityWakeupConfig,
  createdAt: z.number(),
  updatedAt: z.number(),
  lease: identityLease.nullish(),
  authNotice: authNotice.nullish(),
  scopeGap: scopeGap.nullish(),
  channelCount: z.number().optional(),
  unmutedChannelCount: z.number().optional(),
  pendingInboxCount: z.number().optional(),
});

export const safeAppFactory = strict({
  configured: z.boolean(),
  hasConfigToken: z.boolean(),
  configTokenMasked: z.string(),
  hasRefreshToken: z.boolean(),
  refreshTokenMasked: z.string(),
  expiresAt: z.number(),
  teamId: z.string(),
  userId: z.string(),
  authNotice: authNotice.nullish(),
});

export const sidecarHealth = row({
  pid: z.number().optional(),
  status: z.string().optional(),
  running: z.boolean().optional(),
  mode: z.string().optional(),
  userPollerActive: z.boolean().optional(),
  identityCount: z.number().optional(),
  activeIdentityCount: z.number().optional(),
  activeChannelCount: z.number().optional(),
  hostAdapters: z.array(hostAdapterInfo).optional(),
  lastEventAt: z.number().optional(),
  lastError: z.string().optional(),
  updatedAt: z.number().optional(),
  stale: z.boolean().optional(),
});

export const oauthAccountSummary = row({
  identityId: z.string().optional(),
  kind: identityKind.optional(),
  name: z.string().optional(),
  userId: z.string().optional(),
  botId: z.string().optional(),
  teamName: z.string().optional(),
  teamId: z.string().optional(),
});

export const oauthStatus = row({
  status: z.string(),
  kind: identityKind.optional(),
  paneId: z.string().optional(),
  requestedName: z.string().optional(),
  appId: z.string().optional(),
  authorizeUrl: z.string().optional(),
  redirectUri: z.string().optional(),
  localCallbackUrl: z.string().optional(),
  port: z.number().optional(),
  error: z.string().optional(),
  // What authorizing did not change, when it went through.
  note: z.string().optional(),
  account: oauthAccountSummary.nullish(),
  expiresAt: z.number().optional(),
  updatedAt: z.number().optional(),
});

export const safeConfig = row({
  schemaVersion: z.number(),
  pollIntervalSec: z.number(),
  identities: z.array(safeIdentity),
  appFactory: safeAppFactory,
});

export const configSchemaField = row({
  key: z.string(),
  type: z.string().optional(),
  default: z.unknown().optional(),
  defaultValue: z.unknown().optional(),
  env: z.string().optional(),
  secret: z.boolean().optional(),
  editableByModel: z.boolean().optional(),
  description: z.string().optional(),
});

export const capabilitiesCatalog = row({
  tools: z.array(row({ name: z.string(), title: z.string(), description: z.string() })).optional(),
  resources: z.array(row({ uri: z.string(), mimeType: z.string(), description: z.string() })).optional(),
  sidecarFeatures: z.array(z.string()).optional(),
});

export const inboxItem = row({
  id: z.number(),
  identity_id: z.string(),
  channel_id: z.string(),
  ts: z.string(),
  thread_ts: z.string().nullish(),
  sender_name: z.string().optional(),
  matched_rule: z.string(),
  prompt: z.string(),
  status: z.string(),
  delivery_mode: z.string().optional(),
  target_conversation_id: z.string().optional(),
  detail: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
});

export const pendingWakeup = strict({
  id: z.number(),
  identityId: z.string(),
  channelId: z.string(),
  ts: z.string(),
  threadTs: z.string().nullable(),
  senderName: z.string().optional(),
  matchedRule: z.string(),
  prompt: z.string(),
});

// Every field any panel result may carry. Each tool returns a part of it.
export const panelPayload = strict({
  currentThreadId: z.string().optional(),
  changed: z.boolean().optional(),
  stage: identityStage.optional(),
  pluginVersion: z.string().optional(),
  boundIdentity: safeIdentity.nullish(),
  identities: z.array(safeIdentity).optional(),
  channels: z.array(slackChannel).optional(),
  users: z.array(slackUser).optional(),
  activeView: activeView.optional(),
  activeChannel: slackChannel.nullish(),
  messages: z.array(slackMessage).optional(),
  threadMessages: z.array(slackMessage).optional(),
  latestChannelTs: z.string().optional(),
  selfIdentity: selfIdentity.nullish(),
  inboxItems: z.array(inboxItem).optional(),
  pendingWakeups: z.array(pendingWakeup).optional(),
  blockedThreads: z.array(inboxItem).optional(),
  authNotice: authNotice.nullish(),
  appFactory: safeAppFactory.optional(),
  sidecar: sidecarHealth.optional(),
  activeHostId: z.string().optional(),
  pollMode: z.string().optional(),
  hostProfile: hostProfile.optional(),
  hostAdapters: z.array(hostAdapterInfo).optional(),
  oauthStatus: oauthStatus.optional(),
  config: safeConfig.optional(),
  configSchema: z.array(configSchemaField).optional(),
  capabilities: capabilitiesCatalog.optional(),
  syncError: z.string().optional(),
  syncWarning: z.string().optional(),
  rateLimited: z.boolean().optional(),
  synced: z.boolean().optional(),
  seq: z.number().optional(),
  claimed: z.boolean().optional(),
  // app_claim_inbox_wakeup: why a wakeup was not claimed.
  reason: z.string().optional(),
  // app_finish_inbox_wakeup: whether the delivery result was recorded.
  ok: z.boolean().optional(),
  bound: z.boolean().optional(),
  // app_bind_pane_identity: whether the bind took the identity from another pane.
  takenOver: z.boolean().optional(),
  // app_dismiss_inbox: how many items it dismissed.
  dismissed: z.number().optional(),
  duplicate: z.boolean().optional(),
  existingIdentity: safeIdentity.nullish(),
  conflict: identityLease.nullish(),
  leaseLost: z.boolean().optional(),
  leaseHolder: identityLease.nullish(),
  handshakePrompt: z.string().optional(),
  prompt: z.string().optional(),
  yaml: z.string().optional(),
  createAppUrl: z.string().optional(),
  results: z.array(searchResultMessage).optional(),
  publicChannels: z.array(publicChannelOption).optional(),
  publicChannelsError: z.string().optional(),
  joined: z.boolean().optional(),
  // app_leave_channel: whether the identity left the channel.
  left: z.boolean().optional(),
  missingScope: z.boolean().optional(),
  // app_send_message: the message as cached, or null when Slack took its files
  // but has not posted it yet.
  sent: slackMessage.nullish(),
  // app_delete_message: the names of attachments Slack still stores.
  filesKept: z.array(z.string()).optional(),
  // app_get_file_preview: the thumbnail, or null when there is none to show.
  filePreview: filePreview.nullish(),
  inviteCommand: z.string().optional(),
  usedSlackApi: z.boolean().optional(),
  apiError: z.string().optional(),
  query: z.string().optional(),
});

// The results the panels merge: every app_* tool, and open_slack_sidebar.
export function isPanelResult(toolName) {
  return toolName.startsWith('app_') || toolName === 'open_slack_sidebar';
}

// Throws with each mismatch's path when a panel result breaks the protocol.
export function checkPanelPayload(toolName, payload) {
  const result = panelPayload.safeParse(payload);
  if (result.success) return;
  const issues = result.error.issues
    .slice(0, 8)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}${issue.keys ? ' ' + issue.keys.join(', ') : ''}`);
  throw new Error(`Panel protocol mismatch in ${toolName}: ${issues.join('; ')}`);
}
