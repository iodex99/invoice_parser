import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';

/**
 * The production CSP lives in src/renderer/index.html. The Vite dev server needs an inline React-refresh preamble,
 * injected <style> tags and a websocket for hot reload, so in `serve` mode only the CSP is relaxed for localhost.
 * Production builds keep the strict policy (no inline script/style, connect-src 'none').
 */
function devCsp(): Plugin {
  return {
    name: 'ip-dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      // The tag may be split over several lines (formatter), so allow any whitespace between its attributes.
      const tag = /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*\/?>/;
      if (!tag.test(html)) throw new Error('ip-dev-csp: no Content-Security-Policy meta tag found in index.html');
      return html.replace(
        tag,
        `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; ` +
          `style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
          `connect-src ws://localhost:* http://localhost:*; object-src 'none'; base-uri 'none'; form-action 'none'" />`,
      );
    },
  };
}

export default defineConfig({
  main: {
    build: {
      outDir: 'dist/main',
      rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } },
    },
  },
  preload: {
    build: {
      outDir: 'dist/preload',
      rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react(), devCsp()],
    build: {
      outDir: resolve(__dirname, 'dist/renderer'),
      sourcemap: false,
      minify: true,
      rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } },
    },
  },
});
