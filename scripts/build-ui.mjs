import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const htmlTemplatePath = path.join(ROOT, 'src', 'ui', 'index.html');
const cssPath = path.join(ROOT, 'src', 'ui', 'styles.css');
const entryJsPath = path.join(ROOT, 'src', 'ui', 'app.mjs');
const outDir = path.join(ROOT, 'dist');
const outHtmlPath = path.join(outDir, 'app.html');
const manifestPath = path.join(ROOT, 'plugin.json');
const pluginVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version || '1.3.0';

const bundleResult = await esbuild.build({
  entryPoints: [entryJsPath],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  define: {
    __SLACK_SIDEBAR_UI_VERSION__: JSON.stringify(pluginVersion),
  },
});

const jsCode = bundleResult.outputFiles[0].text;
const cssCode = fs.readFileSync(cssPath, 'utf8');
const htmlTemplate = fs.readFileSync(htmlTemplatePath, 'utf8');

const finalHtml = htmlTemplate
  .replace('<!-- INJECT_CSS -->', () => `<style>${cssCode}</style>`)
  .replace('<!-- INJECT_JS -->', () => `<script>${jsCode}</script>`);

if (finalHtml.includes('<script src=') || finalHtml.includes('<link rel="stylesheet"')) {
  throw new Error('Built HTML must be completely self-contained without external script/stylesheet links');
}

const bytes = Buffer.byteLength(finalHtml, 'utf8');
if (bytes >= 10 * 1024 * 1024) {
  throw new Error(`Built HTML exceeds 10 MiB limit (${bytes} bytes)`);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');
console.log(`Built ${outHtmlPath} (${(bytes / 1024).toFixed(1)} KiB)`);
