import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'public',
  publicDir: false,
  resolve: {
    alias: { '/src': fileURLToPath(new URL('src', import.meta.url)) },
  },
  base: './',
  server: {
    port: 4320,
    strictPort: true,
  },
  preview: {
    port: 4320,
    strictPort: true,
  },
  build: {
    target: 'chrome140',
    outDir: '../dist',
    emptyOutDir: true,
  },
});
