import path from 'node:path';
import {
  findBinaryInPath,
  getAgentApiResolution,
  isExecutableFile,
} from '../shared/paths.mjs';

export const antigravityAdapter = {
  id: 'antigravity',
  label: 'Antigravity',
  description: 'Antigravity IDE side panel and agentapi background wakeup.',
  deliveryMode: 'agentapi',
  defaultTimeoutSec: 30,
  sessionEnvVars: ['ANTIGRAVITY_CONVERSATION_ID'],
  capabilities: {
    livePane: true,
    autoCreateSession: false,
    customCwd: false,
    permissionMode: false,
    sandbox: false,
    approveForMe: false,
    trust: false,
    skipGitRepoCheck: false,
    model: false,
    allowedTools: false,
  },
  buildUiToolMeta(_resourceUri, title = 'Slack') {
    return {
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title },
          { type: 'global', title },
        ],
      },
    };
  },
  resolveBinary(overrideBin = '') {
    const clean = String(overrideBin || '').trim();
    if (clean) {
      const isPath = clean.includes(path.sep) || clean.startsWith('.');
      return {
        bin: clean,
        found: isPath
          ? isExecutableFile(path.resolve(clean))
          : Boolean(findBinaryInPath(clean)),
        source: 'target_override',
      };
    }
    return getAgentApiResolution();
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
