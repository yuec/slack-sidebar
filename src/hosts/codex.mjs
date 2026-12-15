import os from 'node:os';
import path from 'node:path';
import { checkCodexReceipt, queueIfCodexBusy, readCodexThreadDirectory } from './codex-thread.mjs';
import { createCodexPollingGuard } from './codex-lifecycle.mjs';
import { THREAD_BINDING_INSTRUCTION } from './registry.mjs';
import {
  findBinaryInPath,
  isExecutableFile,
} from '../shared/paths.mjs';

function extractItemText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) {
    return item.text.trim();
  }
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((part) => {
        if (typeof part === 'string') return part.trim();
        if (part && typeof part.text === 'string') return part.text.trim();
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n');
  }
  return '';
}

export const codexAdapter = {
  id: 'codex',
  label: 'Codex CLI',
  description: 'Codex / ChatGPT Desktop MCP UI and `codex exec` headless thread wakeup.',
  deliveryMode: 'codex',
  defaultTimeoutSec: 600,
  resolveSessionCwd: readCodexThreadDirectory,
  recoverDispatch: queueIfCodexBusy,
  checkReceipt: checkCodexReceipt,
  sessionEnvVars: ['CODEX_THREAD_ID'],
  session: { from: 'meta' },
  docs: {
    order: 1,
    name: 'ChatGPT 桌面版 / Codex',
    shortName: 'ChatGPT / Codex',
    open: '对话右侧 **Show Tabs → Slack**，或让模型打开',
    panel: 'MCP App（React），`thread` 入口',
    sync: '桌面服务托管一个进程',
    notify: '`codex exec --json resume`，对话忙时进 Codex 队列',
  },
  package: {
    dir: 'plugins/slack-sidebar',
    manifest: 'plugins/slack-sidebar/plugin.json',
    files: ['plugin.json', 'mcp.json'],
  },
  // One poller for the desktop service; a thread's stdio process comes and goes.
  pollMode: 'managed',
  createPollingGuard: createCodexPollingGuard,
  opensSystemBrowser: true,
  bindingInstruction: THREAD_BINDING_INSTRUCTION,
  capabilities: {
    // A hidden Codex pane may stay alive and reject unsolicited UI messages.
    backgroundWhenBound: true,
    livePane: true,
    autoCreateSession: true,
    customCwd: true,
    permissionMode: false,
    sandbox: true,
    approveForMe: true,
    trust: true,
    skipGitRepoCheck: true,
    model: true,
    allowedTools: false,
  },
  buildUiToolMeta() {
    return {
      'openai/ui': {
        entrypoints: [{ type: 'thread' }, { type: 'global' }],
      },
    };
  },
  resolveBinary(overrideBin = '', { homeDir = os.homedir(), env = process.env } = {}) {
    const clean = String(overrideBin || '').trim();
    if (clean) {
      const isPath = clean.includes(path.sep) || clean.startsWith('.');
      return {
        bin: clean,
        found: isPath
          ? isExecutableFile(path.resolve(clean))
          : Boolean(findBinaryInPath(clean, env)),
        source: 'target_override',
      };
    }

    const envBin = String(env?.SLACK_SIDEBAR_CODEX_BIN || '').trim();
    if (envBin) {
      const isPath = envBin.includes(path.sep) || envBin.startsWith('.');
      return {
        bin: envBin,
        found: isPath
          ? isExecutableFile(path.resolve(envBin))
          : Boolean(findBinaryInPath(envBin, env)),
        source: 'env',
      };
    }

    const inPath = findBinaryInPath('codex', env);
    if (inPath) {
      return { bin: inPath, found: true, source: 'path' };
    }

    const localBin = path.join(homeDir, '.local', 'bin', 'codex');
    if (isExecutableFile(localBin)) {
      return { bin: localBin, found: true, source: 'local_bin' };
    }

    const chatgptBundle = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
    if (isExecutableFile(chatgptBundle)) {
      return { bin: chatgptBundle, found: true, source: 'chatgpt_desktop_bundle' };
    }

    const codexBundle = '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex';
    if (isExecutableFile(codexBundle)) {
      return { bin: codexBundle, found: true, source: 'codex_desktop_bundle' };
    }

    return { bin: 'codex', found: false, source: 'fallback' };
  },
  buildInvocation(identity, item, { bin } = {}) {
    const target = identity?.target || {};
    const sessionId = String(target.sessionId || '').trim();
    const resolvedCwd = target.cwd ? path.resolve(target.cwd) : '';
    const extraArgs = Array.isArray(target.extraArgs) ? target.extraArgs : [];

    let args;
    if (!sessionId) {
      // New thread via codex exec --json
      args = ['exec', '--json', '-s', target.sandbox || 'workspace-write'];
      if (resolvedCwd) {
        args.push('-C', resolvedCwd);
      }
      if (target.model) {
        args.push('-m', target.model);
      }
      if (target.approveForMe) {
        args.push('--approve-for-me');
      }
      if (target.trust) {
        args.push('--trust');
      }
      if (target.skipGitRepoCheck) {
        args.push('--skip-git-repo-check');
      }
      if (extraArgs.length > 0) {
        args.push(...extraArgs);
      }
      args.push('-');
    } else {
      // Resume thread: --json must precede `resume`; `-s`, `-C`, `--approve-for-me` are unsupported by `codex exec resume`
      args = ['exec', '--json', 'resume'];
      if (target.model) {
        args.push('-m', target.model);
      }
      if (target.trust) {
        args.push('--trust');
      }
      if (target.skipGitRepoCheck) {
        args.push('--skip-git-repo-check');
      }
      if (extraArgs.length > 0) {
        args.push(...extraArgs);
      }
      args.push(sessionId, '-');
    }

    const timeoutMs =
      target.timeoutSec > 0 ? Number(target.timeoutSec) * 1000 : 600000;

    return {
      command: bin,
      args,
      cwd: resolvedCwd || process.cwd(),
      stdin: String(item?.prompt || ''),
      timeoutMs,
    };
  },
  parseOutput(stdout, stderr, expectedSessionId = '') {
    const lines = String(stdout || '').split(/\r?\n/);
    let sessionId = '';
    let summary = '';
    let failedMessage = '';
    let completed = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;

      if (ev.type === 'thread.started') {
        const tid = ev.thread_id || ev.thread?.id || '';
        if (typeof tid === 'string' && tid.trim()) {
          sessionId = tid.trim();
        }
      } else if (ev.type === 'item.completed') {
        const txt = extractItemText(ev.item);
        if (txt) summary = txt;
      } else if (ev.type === 'turn.completed') {
        completed = true;
      } else if (ev.type === 'turn.failed') {
        failedMessage =
          String(ev.error?.message || ev.message || 'codex turn failed').trim();
      }
    }

    if (failedMessage) {
      throw new Error(failedMessage.slice(0, 600));
    }
    if (expectedSessionId && sessionId !== expectedSessionId) {
      throw new Error('Codex 返回的对话与绑定不符，已保留原绑定。');
    }
    if (!sessionId || !completed) {
      throw new Error('未收到 Codex 对话完成回执，请检查原对话。');
    }

    let detail = summary || String(stderr || '').trim();
    if (detail.length > 400) {
      detail = detail.slice(0, 400);
    }

    return {
      sessionId,
      detail: detail || (sessionId ? `dispatched via codex (${sessionId})` : 'dispatched via codex'),
    };
  },
};
