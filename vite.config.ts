import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite-plus';

/** Port the headless API server (`agent-handoff serve`) listens on in development. */
const API_PORT = 4317;

export default defineConfig({
  root: 'src/ui',
  plugins: [react()],
  server: {
    proxy: {
      // Match `/api/...` only. A bare '/api' prefix would also catch the UI's
      // own module `/api.ts` and send it to the API server.
      '^/api/': `http://localhost:${API_PORT}`,
    },
  },
  build: {
    outDir: '../../dist/ui',
    emptyOutDir: true,
  },
  fmt: {
    // .claude/skills holds shared skill files kept identical to their source.
    ignorePatterns: ['dist/**', 'extension/dist/**', 'tests/fixtures/**', '.claude/**'],
    printWidth: 120,
    singleQuote: true,
    semi: true,
  },
  lint: {
    ignorePatterns: ['dist/**', 'extension/dist/**', 'tests/fixtures/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  test: {
    root: '.',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts', 'extension/**/*.test.ts'],
    // Windows CI runners are slow to spawn processes and touch files: tests that
    // run the CLI, a stdio MCP server or many file writes passed in 2-5 s and
    // sometimes timed out at the 5 s default there.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
