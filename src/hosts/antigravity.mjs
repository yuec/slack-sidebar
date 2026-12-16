import path from 'node:path';
import { APP_TITLE } from './registry.mjs';

export const antigravityAdapter = {
  id: 'antigravity',
  label: 'Antigravity',
  description: 'Antigravity IDE side panel and agentapi background wakeup.',
  deliveryMode: 'agentapi',
  defaultTimeoutSec: 30,
  sessionEnvVars: ['ANTIGRAVITY_CONVERSATION_ID'],
  // No call names the conversation: the panel's lease picks the identity and
  // the model registers the conversation with slack_bind_conversation.
  session: { from: 'none' },
  docs: {
    order: 3,
    name: 'Antigravity',
    shortName: 'Antigravity',
    open: '右侧边栏 **`+` → Slack Sidebar App**，或让 Agent 打开',
    panel: 'MCP App，`aux_pane` 入口',
    session: '面板租约和 `ANTIGRAVITY_CONVERSATION_ID`',
    sync: '宿主按 `sidecar.json` 启动',
    notify: '`agentapi send-message`',
  },
  // Built entirely from files kept at the repository root.
  package: {
    dir: 'plugins/antigravity/slack-sidebar',
    manifest: 'plugin.json',
    mcpConfig: 'mcp_config.json',
    files: [],
    copies: ['plugin.json', 'mcp_config.json', 'sidecars/realtime/sidecar.json',
      'src/hosts/antigravity-lifecycle.mjs', 'rules/AGENTS.md'].map((file) => [file, file]),
  },
  // The host starts the poller from sidecars/realtime/sidecar.json.
  pollMode: 'external',
  bindingInstruction:
    '1. When you receive `[Slack Identity Bound]`, remember the `identityId` for future Slack tool calls, read `ANTIGRAVITY_CONVERSATION_ID` if available in the environment, and call `slack_bind_conversation(identityId, conversationId)` once without posting to Slack.',
  handshakePrompt(identity) {
    const name = identity?.name || identity?.handle || identity?.id || 'Slack Agent';
    const team = identity?.teamName || identity?.teamId || 'unknown';
    return [
      `[Slack Identity Bound] 本对话右侧 Slack 侧边栏已绑定身份：@${name} (identityId=${identity.id}, kind=${identity.kind}, workspace=${team})。`,
      `请记住在后续调用 Slack 工具（如 slack_list_channels / slack_read_messages / slack_send_message）时传入 identityId="${identity.id}"。`,
      `请立即检查当前运行环境中的 ANTIGRAVITY_CONVERSATION_ID（若在 shell 环境变量中可用），并调用一次 slack_bind_conversation(identityId="${identity.id}", conversationId="<值>") 登记本会话 ID，以便切走标签页后仍可通过后台唤醒收到消息。`,
      '注意：这是本地握手登记，不要向 Slack 频道发送任何消息。',
    ].join('\n');
  },
  capabilities: {
    livePane: true,
    autoCreateSession: false,
    customCwd: false,
  },
  buildUiToolMeta(_resourceUri, title = APP_TITLE) {
    return {
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title },
          { type: 'global', title },
        ],
      },
    };
  },
  // Antigravity installs agentapi next to itself; that copy wins over PATH.
  binary: {
    name: 'agentapi',
    envVar: 'SLACK_SIDEBAR_AGENTAPI_BIN',
    candidatesFirst: true,
    *candidates({ homeDir }) {
      yield { path: path.join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi'), source: 'antigravity_default' };
    },
  },
  buildInvocation(identity, item, { bin }) {
    const target = identity?.target || {};
    const sessionId = String(target.sessionId || '').trim();
    if (!sessionId) {
      const err = new Error('Missing Antigravity conversationId');
      err.code = 'MISSING_SESSION';
      throw err;
    }
    const timeoutMs =
      target.timeoutSec > 0 ? Number(target.timeoutSec) * 1000 : 30000;
    return {
      command: bin,
      args: ['send-message', '--as-user', sessionId, String(item?.prompt || '')],
      cwd: undefined,
      stdin: null,
      timeoutMs,
    };
  },
  parseOutput(stdout, stderr) {
    const detail = String(stdout || stderr || 'dispatched via agentapi').trim();
    return {
      sessionId: '',
      detail: detail || 'dispatched via agentapi',
    };
  },
};
