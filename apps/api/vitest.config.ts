import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Load apps/api/.env (if present) so integration tests find the test database.
// In CI the variables are set directly and there is no .env file.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
  },
});
