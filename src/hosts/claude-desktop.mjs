import fs from 'node:fs';
import path from 'node:path';
import { getPluginRoot } from '../shared/paths.mjs';

// Claude Chat panels and Claude Code CLI sessions have unrelated identifiers.
// Desktop receives cached events in the panel and never runs a CLI as a fallback.
export const claudeDesktopAdapter = {
  id: 'claude-desktop',
  label: 'Claude Desktop',
  description: 'Claude Chat MCP App with background sync and a local inbox.',
  deliveryMode: 'pane',
  capabilities: { livePane: true, autoCreateSession: false },
};

// Updating or uninstalling the local registration retires a detached worker
// even when the Claude application itself is still running.
export function createClaudeDesktopPollingGuard() {
  const config = process.env.SLACK_SIDEBAR_DESKTOP_CONFIG;
  const entry = path.join(getPluginRoot(), 'src/server/mcp-server.mjs');
  return () => {
    if (!config) return true;
    try {
      const current = JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers?.['slack-sidebar'];
      return Boolean(current?.args?.[0]) && fs.realpathSync(current.args[0]) === entry && !current.disabled &&
        current.env?.SLACK_SIDEBAR_HOST === 'claude-desktop';
    } catch {
      return false;
    }
  };
}
