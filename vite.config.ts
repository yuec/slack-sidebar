import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'plugin.json'), 'utf8'));
const pluginVersion = String(manifest?.version || '3.0.0');

export default defineConfig(({ mode }) => {
  const isProd = mode !== 'development';
  return {
    root: path.resolve(__dirname, 'src/ui'),
    publicDir: false,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src/ui'),
      },
    },
    define: {
      __SLACK_SIDEBAR_UI_VERSION__: JSON.stringify(pluginVersion),
      'process.env.NODE_ENV': JSON.stringify(isProd ? 'production' : 'development'),
    },
    build: {
      outDir: path.resolve(__dirname, 'dist'),
      emptyOutDir: true,
      cssCodeSplit: false,
      assetsInlineLimit: Number.POSITIVE_INFINITY,
      minify: isProd ? 'esbuild' : false,
      lib: {
        entry: path.resolve(__dirname, 'src/ui/main.tsx'),
        name: 'SlackSidebarApp',
        formats: ['iife'],
        fileName: () => 'app.iife.js',
        cssFileName: 'app',
      },
    },
  };
});
