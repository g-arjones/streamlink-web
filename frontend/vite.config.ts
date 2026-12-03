import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { postcssWebosCompat } from './src/compat/postcssWebosCompat';

const staticOutDir = resolve(__dirname, '../src/streamlink_web/static');

function preserveStaticGitkeep(): Plugin {
  return {
    name: 'preserve-static-gitkeep',
    closeBundle() {
      mkdirSync(staticOutDir, { recursive: true });
      writeFileSync(resolve(staticOutDir, '.gitkeep'), '');
    },
  };
}

export default defineConfig({
  plugins: [react(), preserveStaticGitkeep()],
  css: {
    postcss: {
      plugins: [postcssWebosCompat()],
    },
  },
  build: {
    target: 'chrome68',
    cssTarget: 'chrome68',
    outDir: '../src/streamlink_web/static',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      '/streams': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'http://127.0.0.1:8000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
