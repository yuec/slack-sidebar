import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const outHtmlPath = path.join(DIST_DIR, 'app.html');

await build({
  configFile: path.join(ROOT, 'vite.config.ts'),
  mode: 'production',
  logLevel: 'warn',
});

if (!fs.existsSync(DIST_DIR)) {
  throw new Error('Vite build did not produce dist directory');
}

const distFiles = fs.readdirSync(DIST_DIR);
const jsFile = distFiles.find((f) => f === 'app.iife.js') || distFiles.find((f) => f.endsWith('.js'));
const cssFiles = distFiles.filter((f) => f.endsWith('.css')).sort();

if (!jsFile) {
  throw new Error(`Missing built IIFE JS bundle in ${DIST_DIR}`);
}

const jsCode = fs.readFileSync(path.join(DIST_DIR, jsFile), 'utf8').replace(/<\/(script)/gi, '<\\/$1');
const cssCode = cssFiles
  .map((f) => fs.readFileSync(path.join(DIST_DIR, f), 'utf8'))
  .join('\n')
  .replace(/<\/(style)/gi, '<\\/$1');

const template = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Slack Sidebar</title>
  <!-- INJECT_CSS -->
</head>
<body>
  <div id="root"></div>
  <!-- INJECT_JS -->
</body>
</html>
`;

const finalHtml = template
  .replace('<!-- INJECT_CSS -->', () => `<style>${cssCode}</style>`)
  .replace('<!-- INJECT_JS -->', () => `<script>${jsCode}</script>`);

if (!finalHtml.includes('<style>') || !finalHtml.includes('<script>')) {
  throw new Error('Built HTML must include inline <style> and <script> tags');
}
if (finalHtml.includes('<script src=') || finalHtml.includes('<link rel="stylesheet"')) {
  throw new Error('Built HTML must be completely self-contained without external script/stylesheet links');
}

const bytes = Buffer.byteLength(finalHtml, 'utf8');
if (bytes >= 10 * 1024 * 1024) {
  throw new Error(`Built HTML exceeds 10 MiB limit (${bytes} bytes)`);
}

fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');

for (const file of fs.readdirSync(DIST_DIR)) {
  if (file !== 'app.html') {
    fs.rmSync(path.join(DIST_DIR, file), { recursive: true, force: true });
  }
}

console.log(`Built ${outHtmlPath} (${(bytes / 1024).toFixed(1)} KiB)`);
