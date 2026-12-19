import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'";

// Everything (JS, WASM, workers, sample data) is served from this machine. No CDN, no telemetry.
export default defineConfig({
  plugins: [
    react(),
    {
      name: 'datacanvas-csp',
      apply: 'build', // the dev server needs an inline script for hot reload, so CSP is added to builds only
      transformIndexHtml: (html) =>
        html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
    },
  ],
  optimizeDeps: { exclude: ['@duckdb/duckdb-wasm'] },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  test: { include: ['tests/**/*.test.ts'], testTimeout: 60_000 },
});
