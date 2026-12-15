// Runs the Claude Code native pane's tests (test/mod) in Claude Code's mod
// test runner. The pane is part of the Claude package, so the tests run
// against a copy laid out as a mod: the package's manifest, hooks, state
// contract and shared client, with test/mod as its tests folder.
//
// Needs a Claude Code new enough for the pane (2.1.345 or later). It uses
// CLAUDE_BIN when set, else the newest `claude` on PATH or bundled with the
// Claude desktop app, and skips with a note when none is new enough.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = path.join(root, 'plugins/claude/slack-sidebar');
const MIN_VERSION = [2, 1, 345];

function versionOf(bin) {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(out);
    return m ? m.slice(1).map(Number) : null;
  } catch {
    return null;
  }
}

const newer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function candidates() {
  const found = [];
  if (process.env.CLAUDE_BIN) found.push(process.env.CLAUDE_BIN);
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const bin = path.join(dir, 'claude');
    if (fs.existsSync(bin)) found.push(bin);
  }
  // The desktop app keeps Claude Code under each of its profiles.
  const support = path.join(os.homedir(), 'Library', 'Application Support');
  if (fs.existsSync(support)) {
    for (const profile of fs.readdirSync(support).filter((name) => name.startsWith('Claude'))) {
      for (const sub of ['claude-code', 'claude-code-fixed']) {
        const base = path.join(support, profile, sub);
        if (!fs.existsSync(base)) continue;
        for (const entry of fs.readdirSync(base, { recursive: true })) {
          if (String(entry).endsWith(path.join('claude.app', 'Contents', 'MacOS', 'claude'))) found.push(path.join(base, String(entry)));
        }
      }
    }
  }
  return [...new Set(found)];
}

function pickClaude() {
  let best = null;
  for (const bin of candidates()) {
    const version = versionOf(bin);
    if (version && (!best || newer(version, best.version) > 0)) best = { bin, version };
  }
  return best;
}

const claude = pickClaude();
if (!claude || newer(claude.version, MIN_VERSION) < 0) {
  const seen = claude ? `the newest found is ${claude.version.join('.')} (${claude.bin})` : 'no Claude Code was found';
  console.log(`Skipped the native pane tests: they need Claude Code ${MIN_VERSION.join('.')} or later, and ${seen}. Set CLAUDE_BIN to choose one.`);
  process.exit(0);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-pane-mod-'));
try {
  for (const dir of ['.claude-plugin', 'hooks', 'types', 'client']) {
    if (!fs.existsSync(path.join(pkg, dir))) throw new Error(`Missing ${dir} in the Claude package: run npm run build:plugin`);
    fs.cpSync(path.join(pkg, dir), path.join(work, dir), { recursive: true });
  }
  fs.cpSync(path.join(root, 'test/mod'), path.join(work, 'tests'), { recursive: true });
  console.log(`Running the native pane tests with Claude Code ${claude.version.join('.')}`);
  const run = spawnSync(claude.bin, ['plugin', 'test', work], { stdio: 'inherit' });
  process.exitCode = run.status ?? 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
