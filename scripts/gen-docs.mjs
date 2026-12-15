// Writes the README's host tables from the host profiles (src/hosts/*.mjs).
//   node scripts/gen-docs.mjs           rewrite the tables in README.md
//   node scripts/gen-docs.mjs --check   fail when they are out of date
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listHostAdapters } from '../src/hosts/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const readme = path.join(root, 'README.md');
const BEGIN = '<!-- hosts:begin -->';
const END = '<!-- hosts:end -->';

function packageCell({ dir, manifest }) {
  const link = `[\`${manifest.startsWith(dir + '/') ? dir : manifest}\`](./${manifest})`;
  return manifest.startsWith(dir + '/') ? link : `构建生成 \`${dir}\`，源清单为 ${link}`;
}

function sessionCell(host) {
  if (host.session.from === 'meta') return '每次调用带的 `_meta.threadId`';
  if (host.session.from === 'env') return `启动 MCP 时的 \`${host.session.envVar}\``;
  return host.docs.session;
}

export function renderHostTables() {
  const hosts = listHostAdapters().slice().sort((a, b) => a.docs.order - b.docs.order);
  return [
    BEGIN,
    '<!-- 由 scripts/gen-docs.mjs 根据宿主档案（src/hosts/*.mjs）生成。改档案后运行 npm run gen:docs。 -->',
    '',
    '### 入口和面板',
    '',
    '| 客户端 | 插件包 | 怎么打开面板 | 面板形式 |',
    '| --- | --- | --- | --- |',
    ...hosts.map((h) => `| ${h.docs.name} | ${packageCell(h.package)} | ${h.docs.open} | ${h.docs.panel} |`),
    '',
    '### 会话、同步和通知',
    '',
    '| 客户端 | 怎么认出当前对话 | 后台同步 | 面板关闭后怎么通知 | 数据目录 |',
    '| --- | --- | --- | --- | --- |',
    ...hosts.map((h) => `| ${h.docs.shortName} | ${sessionCell(h)} | \`${h.pollMode}\`：${h.docs.sync} | ${h.docs.notify} | \`~/.slack-sidebar/hosts/${h.id}/\` |`),
    END,
  ].join('\n');
}

export function renderReadme(text) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  assert.ok(start >= 0 && end > start, `README.md needs ${BEGIN} and ${END}`);
  return text.slice(0, start) + renderHostTables() + text.slice(end + END.length);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const current = fs.readFileSync(readme, 'utf8');
  const next = renderReadme(current);
  if (process.argv.includes('--check')) {
    assert.equal(current, next, 'README.md host tables are out of date: run npm run gen:docs');
    console.log('README host tables are up to date');
  } else {
    fs.writeFileSync(readme, next);
    console.log('wrote the host tables in README.md');
  }
}
