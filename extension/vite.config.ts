// Builds the extension into extension/dist, loadable as an unpacked extension:
//
//   bun run build:extension
//
// Two builds: the panel and the background worker as modules, then the content
// script as one classic script (pages get it through chrome.scripting, which takes
// no modules).

import path from 'node:path';
import { defineConfig } from 'vite-plus';

const here = (file: string) => path.resolve(import.meta.dirname, file);

export default defineConfig(({ mode }) =>
  mode === 'content'
    ? {
        root: here('.'),
        publicDir: false,
        build: {
          outDir: here('dist'),
          emptyOutDir: false,
          lib: {
            entry: here('src/content.ts'),
            formats: ['iife'],
            name: 'agentHandoffRelay',
            fileName: () => 'content.js',
          },
        },
      }
    : {
        root: here('.'),
        publicDir: here('public'),
        base: './',
        build: {
          outDir: here('dist'),
          emptyOutDir: true,
          rollupOptions: {
            input: { panel: here('panel.html'), background: here('src/background.ts') },
            output: { entryFileNames: '[name].js' },
          },
        },
      },
);
