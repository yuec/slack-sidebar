import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { skillFiles } from '../src/shared/skills.mjs';
import { checkSkills } from './check-skills.mjs';
import { renderProtocolTypes } from './gen-protocol-types.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const codex = 'plugins/slack-sidebar';
const claude = 'plugins/claude/slack-sidebar';
const agy = 'plugins/antigravity/slack-sidebar';
const native = json('plugin.json');
assert.ok(native.version);
assert.equal(native.version, json('package.json').version);
assert.equal(native.version, json('package-lock.json').packages[''].version);
const market = json('.agents/plugins/marketplace.json');
const manifest = json(codex + '/plugin.json');
const mcp = json(codex + '/mcp.json');
const plugin = market.plugins.find((item) => item.name === manifest.name);
const ui = manifest.extensions['com.openai'].interface;
assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
assert.equal(mcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
assert.equal(path.resolve(root, plugin.source.path), path.join(root, codex));
assert.equal(plugin.category, ui.category);
assert.ok(ui.shortDescription.trim() && [...ui.shortDescription].length <= 30);
assert.equal(mcp.mcpServers[manifest.name].env.SLACK_SIDEBAR_PLUGIN_ID, manifest.name + '@' + market.name);
const claudeManifest = json(claude + '/.claude-plugin/plugin.json');
const claudeMarket = json('plugins/claude/.claude-plugin/marketplace.json');
assert.equal(path.resolve(root, 'plugins/claude', claudeMarket.plugins[0].source), path.join(root, claude));
assert.equal(json(claude + '/.mcp.json')[native.name].env.SLACK_SIDEBAR_HOST, 'claude-code');
for (const meta of [manifest, claudeManifest]) {
  assert.equal(meta.name, native.name);
  assert.equal(meta.version, native.version);
}

const entries = ['src/server/mcp-server.mjs', 'src/sidecar/realtime-sidecar.mjs'];
const shared = ['dist/app.html', 'assets/logo.svg', 'LICENSE', ...skillFiles];
const nativeOnly = ['plugin.json', 'mcp_config.json', 'sidecars/realtime/sidecar.json',
  'src/hosts/antigravity-lifecycle.mjs', 'rules/AGENTS.md'];
const layouts = new Map([
  [codex, ['plugin.json', 'mcp.json']],
  // The mod draws the Code tab's Slack pane: see hooks/pane.tsx. It imports the
  // shared panel client, copied in from src/client below.
  [claude, ['.claude-plugin/plugin.json', '.mcp.json', 'hooks/hooks.json', 'hooks/pane.tsx', 'types/index.d.ts',
    'client/panel-client.ts', 'client/protocol.d.ts']],
  [agy, nativeOnly],
]);

// The panels' protocol types must match the protocol and the server's tools.
assert.equal(fs.readFileSync(path.join(root, 'src/client/protocol.d.ts'), 'utf8'), await renderProtocolTypes(),
  'src/client/protocol.d.ts is out of date: run npm run gen:protocol');
const copies = new Map([[claude, [['src/client/panel-client.ts', 'client/panel-client.ts'],
  ['src/client/protocol.d.ts', 'client/protocol.d.ts']]]]);

// Ship only declared components. State, credentials and dependencies stay out
// of the marketplace even if an extra file was added to a package directory.
for (const [dest, files] of layouts) {
  const dir = path.join(root, dest);
  fs.mkdirSync(dir, { recursive: true });
  assert.ok(!fs.lstatSync(dir).isSymbolicLink());
  const allowed = new Set([...files, ...shared, ...entries]);
  for (const file of fs.readdirSync(dir, { recursive: true })) {
    const stat = fs.lstatSync(path.join(dir, file));
    if (stat.isDirectory()) continue;
    assert.ok(stat.isFile() && allowed.has(file.split(path.sep).join('/')), 'Unexpected plugin file: ' + file);
  }
}

// Compile once. Keep the sidecar as a separate module so its import.meta.url
// entrypoint check cannot run the worker inside the server bundle.
const output = await build({
  absWorkingDir: root,
  entryPoints: entries,
  outbase: '.',
  outdir: path.join(root, codex),
  write: false,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  external: ['../sidecar/realtime-sidecar.mjs'],
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
  legalComments: 'inline',
});
const runtime = new Map(output.outputFiles.map((file) => [
  path.relative(path.join(root, codex), file.path).split(path.sep).join('/'), file.contents,
]));
for (const file of shared) runtime.set(file, fs.readFileSync(path.join(root, file)));
for (const [dest, files] of layouts) {
  const dir = path.join(root, dest);
  for (const file of [...entries, ...shared, ...(dest === agy ? nativeOnly : [])]) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, runtime.get(file) ?? fs.readFileSync(path.join(root, file)));
  }
  for (const [from, to] of copies.get(dest) || []) {
    const target = path.join(dir, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, from), target);
  }
  for (const file of [ui.logo, ui.composerIcon, ...files, ...entries, ...shared]) {
    assert.ok(fs.statSync(path.join(dir, file)).size > 0, 'Missing ' + file);
  }
  console.log('Built ' + native.name + ' ' + native.version + ' in ' + dest);
}

await checkSkills({ codex, 'claude-code': claude, antigravity: agy });
