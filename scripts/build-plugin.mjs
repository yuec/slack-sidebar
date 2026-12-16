import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { APP_TITLE, listHostAdapters } from '../src/hosts/index.mjs';
import { checkSkills } from './check-skills.mjs';
import { renderProtocolTypes } from './gen-protocol-types.mjs';
import { packageEntries as entries, packageShared as shared } from './package-layout.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
// Each host's profile declares its package (src/hosts/*.mjs).
const hosts = listHostAdapters();
const native = json('plugin.json');
assert.ok(native.version);
assert.equal(native.version, json('package.json').version);
assert.equal(native.version, json('package-lock.json').packages[''].version);

// Both panels show the name every host shows.
const clientTitle = /export const APP_TITLE = '([^']+)'/.exec(
  fs.readFileSync(path.join(root, 'src/client/panel-client.ts'), 'utf8'))?.[1];
assert.equal(clientTitle, APP_TITLE, 'src/client/panel-client.ts APP_TITLE');

// Every package carries plugin.json's name, version and display name, names
// its MCP server after the plugin, and starts the server as its own host:
// nothing defaults SLACK_SIDEBAR_HOST.
const required = new Map();
for (const host of hosts) {
  const pkg = host.package;
  const meta = json(pkg.manifest);
  assert.equal(meta.name, native.name, pkg.manifest);
  assert.equal(meta.version, native.version, pkg.manifest);
  const shown = meta.displayName ?? Object.values(meta.extensions || {})
    .map((ext) => ext?.interface?.displayName).find(Boolean);
  assert.equal(shown, APP_TITLE, pkg.manifest + ' display name');
  const config = json(pkg.mcpConfig);
  const servers = config.mcpServers || config;
  const [key, server] = Object.entries(servers)
    .find(([, entry]) => entry?.args?.some((arg) => String(arg).endsWith('src/server/mcp-server.mjs'))) || [];
  assert.ok(server, pkg.mcpConfig + ' starts no MCP server');
  assert.equal(key, native.name, pkg.mcpConfig + ' server name');
  assert.equal(server.env?.SLACK_SIDEBAR_HOST, host.id, pkg.mcpConfig);
  assert.equal(server.env?.SLACK_SIDEBAR_POLL_MODE, host.pollMode, pkg.mcpConfig);
  const extra = pkg.check?.({ json, native, root, dir: path.join(root, pkg.dir) }) || [];
  required.set(pkg.dir, extra.map((file) => path.normalize(file)));
}

const layouts = new Map(hosts.map(({ package: pkg }) => [pkg.dir, {
  files: [...(pkg.files || []), ...(pkg.copies || []).map(([, to]) => to)],
  copies: pkg.copies || [],
}]));

// The panels' protocol types must match the protocol and the server's tools.
assert.equal(fs.readFileSync(path.join(root, 'src/client/protocol.d.ts'), 'utf8'), await renderProtocolTypes(),
  'src/client/protocol.d.ts is out of date: run npm run gen:protocol');

// Ship only declared components. State, credentials and dependencies stay out
// of the marketplace even if an extra file was added to a package directory.
for (const [dest, { files }] of layouts) {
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
const outdir = path.join(root, hosts[0].package.dir);
const output = await build({
  absWorkingDir: root,
  entryPoints: entries,
  outbase: '.',
  outdir,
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
  path.relative(outdir, file.path).split(path.sep).join('/'), file.contents,
]));
for (const file of shared) runtime.set(file, fs.readFileSync(path.join(root, file)));
for (const [dest, { files, copies }] of layouts) {
  const dir = path.join(root, dest);
  for (const file of [...entries, ...shared]) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, runtime.get(file) ?? fs.readFileSync(path.join(root, file)));
  }
  for (const [from, to] of copies) {
    const target = path.join(dir, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, from), target);
  }
  for (const file of [...required.get(dest), ...files, ...entries, ...shared]) {
    assert.ok(fs.statSync(path.join(dir, file)).size > 0, 'Missing ' + file);
  }
  console.log('Built ' + native.name + ' ' + native.version + ' in ' + dest);
}

await checkSkills(Object.fromEntries(hosts.map((host) => [host.id, host.package.dir])));
