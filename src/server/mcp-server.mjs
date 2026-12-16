// The Slack Sidebar MCP server: loads every resource and tool, connects stdio
// and runs the poller the host's profile asks for.
// Only modules directly in src/server import ../sidecar/realtime-sidecar.mjs:
// the plugin build keeps that path external so the worker is not bundled in.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { closeDb, getDb } from '../shared/db.mjs';
import { getDaemonLockPath } from '../shared/paths.mjs';
import { inspectSidecarLock, startRealtimePoller } from '../sidecar/realtime-sidecar.mjs';
import { ACTIVE_HOST, ACTIVE_POLL_MODE, HOST, oauthManager, PLUGIN_ROOT, server } from './context.mjs';
// Registration order is the tools/list order: resources, then each domain.
import './resources.mjs';
import './tools/sidebar.mjs';
import './tools/identities.mjs';
import './tools/onboarding.mjs';
import './tools/channels.mjs';
import './tools/messages.mjs';
import './tools/files.mjs';
import './tools/inbox.mjs';
import './tools/settings.mjs';

let embeddedPoller = null;

let serverShutdownDone = false;

// A Codex app-server can replace a thread's stdio process at any time. Keep the
// single poller tied to the app-server, independent of those short connections.
let workerCheck = null;

function superviseDesktopPoller() {
  const ownerPid = process.ppid;
  const lockPath = getDaemonLockPath({ hostId: ACTIVE_HOST });
  const enabled = HOST.createPollingGuard ? HOST.createPollingGuard() : () => true;
  const ensureRunning = () => {
    if (!enabled() || inspectSidecarLock(lockPath).alive) return;
    const worker = spawn(process.execPath, [
      path.join(PLUGIN_ROOT, 'src/sidecar/realtime-sidecar.mjs'),
      '--host', ACTIVE_HOST, '--source', 'managed', '--owner-pid', String(ownerPid),
    ], { detached: true, stdio: 'ignore' });
    worker.on('error', (err) => process.stderr.write(`[slack-mcp] poller: ${err.code}\n`));
    worker.unref();
  };
  ensureRunning();
  workerCheck = setInterval(ensureRunning, 5000);
  workerCheck.unref();
}

function shutdownServer(signal = '') {
  if (serverShutdownDone) return;
  serverShutdownDone = true;
  if (workerCheck) clearInterval(workerCheck);
  try {
    embeddedPoller?.stop();
  } catch {
    // ignore
  }
  try {
    oauthManager.close();
  } catch {
    // ignore
  }
  try {
    closeDb();
  } catch {
    // ignore
  }
  if (signal) {
    process.exit(0);
  }
}

async function main() {
  const transport = new StdioServerTransport();
  transport.onclose = () => shutdownServer();
  process.stdin.once('end', () => shutdownServer());
  await server.connect(transport);

  if (ACTIVE_POLL_MODE === 'managed' && process.ppid > 1) {
    superviseDesktopPoller();
  } else if (ACTIVE_POLL_MODE === 'embedded' || ACTIVE_POLL_MODE === 'managed') {
    embeddedPoller = startRealtimePoller({
      source: 'embedded',
      hostId: ACTIVE_HOST,
      db: getDb(),
      closeDbOnStop: false,
    });
  }
}

process.on('SIGINT', () => shutdownServer('SIGINT'));

process.on('SIGTERM', () => shutdownServer('SIGTERM'));

main().catch((err) => {
  process.stderr.write(`[slack-mcp] fatal error: ${err?.stack || err?.message}\n`);
  shutdownServer();
  process.exit(1);
});
