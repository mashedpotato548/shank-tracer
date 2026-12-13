import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// Each build carries a stamp, and publishes it beside the app: a copy already open on a phone
// compares the two to learn that a newer one is online.
const version = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version;
const build = `${version}-${new Date().toISOString().slice(0, 19)}`;

// Relative base so the same build works at a domain root and under /<repo>/ on GitHub Pages.
export default defineConfig({
  base: './',
  build: { target: 'es2022', sourcemap: false },
  define: { __VERSION__: JSON.stringify(version), __BUILD__: JSON.stringify(build) },
  plugins: [
    {
      name: 'version-file',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ version, build }) });
      },
    },
  ],
  test: { include: ['tests/**/*.test.ts'] },
} as Parameters<typeof defineConfig>[0]);
