// Every tool goes through registerTool. It runs the call in its conversation's
// context, keeps a panel to the identity bound to its conversation and a Bot
// to the channels it joined, and, under test, checks each panel result
// against the panel protocol.
import { getIdentityById, loadConfig } from '../shared/config.mjs';
import { getJoinedChannel } from '../shared/conversations.mjs';
import { getDb } from '../shared/db.mjs';
import { checkPanelPayload, isPanelResult } from '../protocol/panel.mjs';
import { ACTIVE_HOST, server } from './context.mjs';
import { resolveModelIdentity } from './state.mjs';
import { belongsToThread, currentThread, withToolContext } from './thread-context.mjs';

const CHECK_PROTOCOL = process.env.SLACK_SIDEBAR_CHECK_PROTOCOL === '1';

// Model tools that only read Slack declare this. They write only the plugin's own
// cache (SQLite, saved attachments) and change nothing in Slack, so hosts that
// read MCP annotations, such as Codex, run them without an approval prompt.
// Tools that post, delete, bind or change settings leave it out and keep the prompt.
export const READ_ONLY_TOOL = Object.freeze({ readOnlyHint: true, openWorldHint: true });

export function registerTool(name, definition, handler) {
  server.registerTool(name, definition, (args, extra) => {
    return withToolContext(ACTIVE_HOST, args, extra, async () => {
      const thread = currentThread();
      const identityId = args?.identityId || args?.existingIdentityId;
      if (thread && name.startsWith('app_') && identityId &&
          !['app_get_bootstrap', 'app_bind_pane_identity', 'app_poll_updates'].includes(name)) {
        const identity = getIdentityById(loadConfig(), identityId);
        if (!belongsToThread(identity) && (name !== 'app_remove_identity' || identity?.target.sessionId)) {
          return { isError: true, content: [{ type: 'text', text: '此身份未绑定当前对话，请先在侧栏绑定。' }] };
        }
      }
      // Explicit channel IDs also reach UI tools that read the shared cache directly.
      // Joining is the one operation that precedes membership. Polls recover a stale view below.
      if (args?.channelId && name !== 'app_join_public_channel' && name !== 'app_poll_updates') {
        const { identity, error } = resolveModelIdentity(loadConfig(), args.identityId);
        if (error) return { isError: true, content: [{ type: 'text', text: error }] };
        if (identity.kind === 'bot' && !getJoinedChannel(getDb(), identity, args.channelId)) {
          return { isError: true, content: [{ type: 'text', text: 'Bot 仅支持已加入的公开频道和私有频道。' }] };
        }
      }
      const result = await handler(args, extra);
      if (thread && result.structuredContent && isPanelResult(name)) {
        result.structuredContent.currentThreadId = thread;
        // The server has already persisted the binding. No synthetic chat message is needed.
        if (name !== 'app_get_handshake_prompt') delete result.structuredContent.handshakePrompt;
      }
      // The test suites check every panel result against the panel protocol.
      if (CHECK_PROTOCOL && result.structuredContent && isPanelResult(name)) {
        checkPanelPayload(name, result.structuredContent);
      }
      return result;
    });
  });
}
