import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Load apps/api/.env (if present) so integration tests find the test database.
// In CI the variables are set directly and there is no .env file.
if (existsSync('.env')) process.loadEnvFile('.env');
// TEST ONLY: the superuser connection used to inspect audit rows (ADMIN_DATABASE_URL). It lives in
// .env.test so that `pnpm dev` / `pnpm start` (which load only .env) never see it. In CI it is set
// on the Test step only.
if (existsSync('.env.test')) process.loadEnvFile('.env.test');

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
  },
});
