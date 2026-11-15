import { defineConfig } from 'tsup';

// Bundles the API and its internal workspace packages (@gym/*) into dist/.
// Third-party dependencies stay external and are installed in production normally.
export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: [/^@gym\//],
});
