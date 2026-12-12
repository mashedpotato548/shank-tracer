import { defineConfig } from 'vite';

// Relative base so the same build works at a domain root and under /<repo>/ on GitHub Pages.
export default defineConfig({
  base: './',
  build: { target: 'es2022', sourcemap: false },
  test: { include: ['tests/**/*.test.ts'] },
} as Parameters<typeof defineConfig>[0]);
