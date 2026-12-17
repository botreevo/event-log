import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';

export default defineConfig({
  base: './',
  plugins: [preact()],
  server: { port: 5174, strictPort: true, fs: { allow: ['..'] } },
  build: { target: 'es2022' },
  test: { include: ['src/**/*.test.ts'] },
});
