import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareSemverDesc,
  findBinaryInPath,
  isExecutableFile,
} from '../shared/paths.mjs';
import { THREAD_BINDING_INSTRUCTION } from './registry.mjs';

function subdirectories(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

// One version folder holds a build folder with claude.app or a bare binary,
// or the binary itself.
function binaryInVersionDir(verDir) {
  for (const sub of subdirectories(verDir)) {
    const appCandidate = path.join(verDir, sub, 'claude.app', 'Contents', 'MacOS', 'claude');
    if (isExecutableFile(appCandidate)) return appCandidate;
    const binCandidate = path.join(verDir, sub, 'claude');
    if (isExecutableFile(binCandidate)) return binCandidate;
  }
  const directCandidate = path.join(verDir, 'claude');
  return isExecutableFile(directCandidate) ? directCandidate : '';
}

// The Claude desktop app downloads Claude Code into each of its profiles, as
// <profile>/claude-code/<version>/<build>/claude.app. Every profile (Claude,
// Claude-2, ...) updates on its own, so the newest version can be in any of
// them: look in all of them and take the highest version. On a tie the
// default profile wins, then the others by name.
export function findClaudeDesktopBinary(homeDir = os.homedir()) {
  const support = path.join(homeDir, 'Library', 'Application Support');
  const profiles = subdirectories(support)
    .filter((name) => name.startsWith('Claude'))
    .sort((a, b) => Number(b === 'Claude') - Number(a === 'Claude'));

  let best = null;
  for (const profile of profiles) {
    const baseDir = path.join(support, profile, 'claude-code');
    for (const version of subdirectories(baseDir).sort(compareSemverDesc)) {
      if (best && compareSemverDesc(version, best.version) >= 0) break;
      const bin = binaryInVersionDir(path.join(baseDir, version));
      if (bin) {
        best = { version, bin };
        break;
      }
    }
  }
  return best?.bin || '';
}

function parseClaudeJsonEnvelope(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // scan line-by-line from bottom for last valid JSON object
  }
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // continue scanning
    }
  }
  return null;
}

export const claudeCodeAdapter = {
  id: 'claude-code',
  label: 'Claude Code',
  description: 'Claude Code native pane and headless session dispatch (`claude -p`).',
  deliveryMode: 'claude-code',
  defaultTimeoutSec: 600,
  sessionEnvVars: ['CLAUDE_CODE_SESSION_ID'],
  // Fixed when Claude Code starts the MCP server; /clear can make it stale.
  session: { from: 'env', envVar: 'CLAUDE_CODE_SESSION_ID' },
  // The Code tab cannot run an MCP App's tool calls: the plugin's hooks module
  // draws a native pane instead (plugins/claude/slack-sidebar/hooks/pane.tsx).
  panel: 'native',
  docs: {
    order: 2,
    name: 'Claude Code（终端和 Claude 桌面版的 Code 标签页）',
    shortName: 'Claude Code',
    open: '点输入框上方 Slack 状态栏右侧的图标，或输入 `/slack-sidebar:slack-sidebar`',
    panel: '原生面板（Claude Code mod）',
    sync: '内嵌在 MCP 进程里',
    notify: '会话开着时直接作为一轮对话送入，会话关闭后用 `claude -p`',
  },
  package: {
    dir: 'plugins/claude/slack-sidebar',
    manifest: 'plugins/claude/slack-sidebar/.claude-plugin/plugin.json',
    files: ['.claude-plugin/plugin.json', '.mcp.json', 'hooks/hooks.json', 'hooks/pane.tsx', 'types/index.d.ts'],
    // The native pane imports the panel client shared with the React panel.
    copies: [['src/client/panel-client.ts', 'client/panel-client.ts'], ['src/client/protocol.d.ts', 'client/protocol.d.ts']],
  },
  pollMode: 'embedded',
  opensSystemBrowser: true,
  bindingInstruction: THREAD_BINDING_INSTRUCTION,
  manifestPath: '.claude-plugin/plugin.json',
  capabilities: {
    livePane: true,
    autoCreateSession: true,
    customCwd: true,
    permissionMode: true,
    sandbox: false,
    approveForMe: false,
    trust: false,
    skipGitRepoCheck: false,
    model: true,
    allowedTools: true,
  },
  buildUiToolMeta() {
    return {};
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

    const envBin = String(env?.SLACK_SIDEBAR_CLAUDE_BIN || '').trim();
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

    const inPath = findBinaryInPath('claude', env);
    if (inPath) {
      return { bin: inPath, found: true, source: 'path' };
    }

    const localCandidates = [
      path.join(homeDir, '.claude', 'local', 'claude'),
      path.join(homeDir, '.local', 'bin', 'claude'),
    ];
    for (const candidate of localCandidates) {
      if (isExecutableFile(candidate)) {
        return { bin: candidate, found: true, source: 'local_bin' };
      }
    }

    const desktopBin = findClaudeDesktopBinary(homeDir);
    if (desktopBin) {
      return { bin: desktopBin, found: true, source: 'claude_desktop_bundle' };
    }

    return { bin: 'claude', found: false, source: 'fallback' };
  },
  buildInvocation(identity, item, { bin } = {}) {
    const target = identity?.target || {};
    const sessionId = String(target.sessionId || '').trim();
    const args = ['-p', '--output-format', 'json'];
    if (sessionId) {
      args.push('--resume', sessionId);
    }
    args.push('--permission-mode', target.permissionMode || 'dontAsk');
    if (Array.isArray(target.allowedTools) && target.allowedTools.length > 0) {
      args.push('--allowedTools', ...target.allowedTools);
    }
    if (target.model) {
      args.push('--model', target.model);
    }
    if (Array.isArray(target.extraArgs) && target.extraArgs.length > 0) {
      args.push(...target.extraArgs);
    }

    const cwd = target.cwd ? path.resolve(target.cwd) : process.cwd();
    const timeoutMs =
      target.timeoutSec > 0 ? Number(target.timeoutSec) * 1000 : 600000;

    return {
      command: bin,
      args,
      cwd,
      stdin: String(item?.prompt || ''),
      timeoutMs,
    };
  },
  parseOutput(stdout, stderr) {
    const parsed = parseClaudeJsonEnvelope(stdout);
    if (parsed?.is_error === true) {
      const errMsg =
        parsed.result ||
        parsed.error ||
        stderr ||
        'claude returned is_error=true';
      throw new Error(String(errMsg).trim().slice(0, 600));
    }

    const sessionId =
      typeof parsed?.session_id === 'string' ? parsed.session_id.trim() : '';

    let detail = '';
    if (parsed && parsed.result !== undefined && parsed.result !== null) {
      detail =
        typeof parsed.result === 'string'
          ? parsed.result.trim()
          : JSON.stringify(parsed.result);
    } else if (String(stdout || '').trim()) {
      detail = String(stdout).trim();
    } else if (String(stderr || '').trim()) {
      detail = String(stderr).trim();
    }

    if (detail.length > 400) {
      detail = detail.slice(0, 400);
    }

    return {
      sessionId,
      detail:
        detail ||
        (sessionId ? `dispatched via claude-code (${sessionId})` : 'dispatched via claude-code'),
    };
  },
};
