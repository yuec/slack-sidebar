import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { checkCodexReceipt, queueIfCodexBusy, readCodexThreadDirectory } from './codex-thread.mjs';
import { createCodexPollingGuard } from './codex-lifecycle.mjs';
import { THREAD_BINDING_INSTRUCTION } from './registry.mjs';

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

function readCodexConfig({ env = process.env, home = os.homedir() } = {}) {
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  try {
    return parseToml(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'));
  } catch {
    return {};
  }
}

// codex exec refuses a folder outside a Git repository unless told to skip
// that check, even one the person marked trusted in Codex. A thread's folder
// that Codex trusts (config.toml, [projects."<path>"] trust_level =
// "trusted") is enough to resume it there.
export function isTrustedCodexDirectory(dir, options) {
  if (!dir) return false;
  const projects = readCodexConfig(options).projects || {};
  const names = new Set([path.resolve(dir)]);
  try {
    names.add(fs.realpathSync(dir));
  } catch {
    // A folder that is gone is trusted by its name alone.
  }
  return [...names].some((name) => projects[name]?.trust_level === 'trusted');
}

const PLUGIN_ID = 'slack-sidebar@slack-sidebar-local';

// Nobody can click in `codex exec`: it cancels every approval, so a wakeup
// could read Slack but never answer. Let this one run post, text and files
// alike, and leave every other tool to the person's own rules. A rule they
// saved for this tool themselves wins.
export function allowSlackPosts({ env = process.env, home } = {}) {
  const pluginId = env.SLACK_SIDEBAR_PLUGIN_ID || PLUGIN_ID;
  // `-c` splits its path at dots and takes quotes as part of a name, so the id
  // has to go in bare. Quoted, Codex accepts the setting and ignores it.
  if (!/^[\w@-]+$/.test(pluginId)) return [];
  const saved = readCodexConfig({ env, home }).plugins?.[pluginId]
    ?.mcp_servers?.['slack-sidebar']?.tools?.slack_send_message?.approval_mode;
  if (saved) return [];
  return ['-c', `plugins.${pluginId}.mcp_servers.slack-sidebar.tools.slack_send_message.approval_mode="approve"`];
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
    open: '对话右侧 **Show Tabs → Slack Sidebar App**，或让模型打开',
    panel: 'MCP App（React），`thread` 入口',
    sync: '桌面服务托管一个进程',
    notify: '`codex exec --json resume`，对话忙时进 Codex 队列',
  },
  package: {
    dir: 'plugins/slack-sidebar',
    manifest: 'plugins/slack-sidebar/plugin.json',
    mcpConfig: 'plugins/slack-sidebar/mcp.json',
    files: ['plugin.json', 'mcp.json'],
    // The ChatGPT/Codex marketplace lists the package and installs it by id.
    check({ json, root, dir }) {
      const manifest = json('plugins/slack-sidebar/plugin.json');
      const mcp = json('plugins/slack-sidebar/mcp.json');
      const market = json('.agents/plugins/marketplace.json');
      const listed = market.plugins.find((item) => item.name === manifest.name);
      const ui = manifest.extensions['com.openai'].interface;
      assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
      assert.equal(mcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
      assert.equal(path.resolve(root, listed.source.path), dir);
      assert.equal(listed.category, ui.category);
      assert.ok(market.interface.displayName.startsWith(ui.displayName), 'marketplace display name');
      assert.ok(ui.shortDescription.trim() && [...ui.shortDescription].length <= 30);
      assert.equal(mcp.mcpServers[manifest.name].env.SLACK_SIDEBAR_PLUGIN_ID, manifest.name + '@' + market.name);
      assert.equal(PLUGIN_ID, manifest.name + '@' + market.name);
      return [ui.logo, ui.composerIcon];
    },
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
  },
  // Passed to `codex exec`. A resumed thread keeps its own sandbox and
  // approvals: only model, trust and skipGitRepoCheck apply to it.
  options: {
    model: { type: 'text', label: '指定模型 (可选)', placeholder: '留空使用客户端默认模型', panel: true },
    sandbox: {
      type: 'enum',
      label: 'Codex 沙箱策略',
      default: 'workspace-write',
      values: [
        { value: 'workspace-write', label: 'workspace-write（工作区可写，推荐）' },
        { value: 'read-only', label: 'read-only（只读分析）' },
        { value: 'danger-full-access', label: 'danger-full-access（完全访问）' },
      ],
      panel: true,
    },
    approveForMe: { type: 'boolean', label: '新对话自动批准（--approve-for-me）' },
    trust: { type: 'boolean', label: '信任工作目录（--trust）' },
    skipGitRepoCheck: { type: 'boolean', label: '跳过 Git 仓库检查（--skip-git-repo-check）' },
  },
  buildUiToolMeta() {
    return {
      'openai/ui': {
        entrypoints: [{ type: 'thread' }, { type: 'global' }],
      },
    };
  },
  binary: {
    name: 'codex',
    envVar: 'SLACK_SIDEBAR_CODEX_BIN',
    *candidates({ homeDir }) {
      yield { path: path.join(homeDir, '.local', 'bin', 'codex'), source: 'local_bin' };
      yield { path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', source: 'chatgpt_desktop_bundle' };
      yield { path: '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex', source: 'codex_desktop_bundle' };
    },
  },
  buildInvocation(identity, item, { bin } = {}) {
    const target = identity?.target || {};
    const sessionId = String(target.sessionId || '').trim();
    const resolvedCwd = target.cwd ? path.resolve(target.cwd) : '';
    const extraArgs = Array.isArray(target.extraArgs) ? target.extraArgs : [];
    const skipGitRepoCheck = Boolean(target.skipGitRepoCheck) || isTrustedCodexDirectory(resolvedCwd);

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
      if (skipGitRepoCheck) {
        args.push('--skip-git-repo-check');
      }
      args.push(...allowSlackPosts());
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
      if (skipGitRepoCheck) {
        args.push('--skip-git-repo-check');
      }
      args.push(...allowSlackPosts());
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
