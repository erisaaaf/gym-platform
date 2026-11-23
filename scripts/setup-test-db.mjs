// LOCAL TEST SETUP. Creates/refreshes the test-only fixture role in the local Docker database
// (gym_platform_test only). Run after `pnpm db:up` and after every migration:
//   pnpm db:setup-test
//
// - Generates a random fixture password ONCE and stores it only in git-ignored .env files
//   (apps/api/.env, packages/db/.env). It is never printed or committed.
// - Writes ADMIN_DATABASE_URL (local superuser, test harness only) to packages/db/.env.
// - Runs packages/db/sql/test-fixtures-role.sql, which aborts unless the target is exactly
//   gym_platform_test.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const CONTAINER = 'gym-platform-postgres';
const HOST = 'localhost:5440';
const TEST_DB = 'gym_platform_test';
const ENV_FILES = ['apps/api/.env', 'packages/db/.env'];

function readEnv(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

function setVar(content, name, value) {
  const line = `${name}="${value}"`;
  const pattern = new RegExp(`^${name}=.*$`, 'm');
  return pattern.test(content) ? content.replace(pattern, line) : `${content.trimEnd()}\n${line}\n`;
}

function existingPassword() {
  for (const file of ENV_FILES) {
    const match = readEnv(file).match(
      /^TEST_FIXTURES_DATABASE_URL="?postgresql:\/\/gym_test_fixtures:([^@]+)@/m,
    );
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

for (const file of ENV_FILES) {
  if (!existsSync(file)) {
    console.error(`${file} is missing. Run \`pnpm setup\` first.`);
    process.exit(1);
  }
}

const password = existingPassword() ?? randomBytes(24).toString('base64url');
const fixturesUrl = `postgresql://gym_test_fixtures:${encodeURIComponent(password)}@${HOST}/${TEST_DB}`;

execFileSync(
  'docker',
  [
    'exec',
    CONTAINER,
    'psql',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
    '-d',
    TEST_DB,
    '-v',
    `fixtures_password=${password}`,
    '-f',
    '/gym-sql/test-fixtures-role.sql',
  ],
  { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
);

for (const file of ENV_FILES) {
  let content = setVar(readEnv(file), 'TEST_FIXTURES_DATABASE_URL', fixturesUrl);
  if (file === 'packages/db/.env') {
    // Local superuser (docker-compose LOCAL ONLY password), for the isolation test harness.
    content = setVar(
      content,
      'ADMIN_DATABASE_URL',
      `postgresql://postgres:postgres_local_only@${HOST}/${TEST_DB}`,
    );
  }
  writeFileSync(file, content);
}
console.warn('Test fixture role ready; credentials written to git-ignored .env files.');
