import { base } from '@gym/config/eslint/base';

/**
 * Data-access boundaries (security review M4, paths b–d, L-3a-3). Each restriction lists the
 * only places in `src/` that may use it. The same rules are enforced, independently of ESLint,
 * by test/architecture.test.ts (which also rejects eslint-disable comments for these rules).
 * Tests and operator scripts are outside `src/` and are not restricted.
 */
const ZONES = [
  'src/data-access/**',
  'src/modules/auth/**',
  'src/modules/authz/**',
  'src/server.ts',
];

const IMPORT_RESTRICTIONS = [
  {
    // Path b: no database access outside the data-access layer and the auth/authz modules.
    allow: ['src/data-access/**', 'src/modules/auth/**', 'src/modules/authz/**', 'src/server.ts'],
    path: {
      name: '@gym/db',
      // Type imports too: a route module that can name DatabaseClient can accept one.
      message: 'Use a repository from src/data-access (M4).',
    },
  },
  {
    // Path d: only server.ts creates the database client.
    allow: ['src/server.ts'],
    path: { name: '@gym/db/client', message: 'Only server.ts may create the database client.' },
  },
  {
    // Path c: permission checks happen in the authorization module only.
    allow: ['src/modules/authz/**'],
    path: {
      name: '@gym/permissions',
      importNames: ['authorizeGym', 'authorizePlatform'],
      message: 'Use the guards from modules/authz (requireGymPermission / requireGymAccess).',
    },
  },
  {
    // L-3a-3: only the auth/authz modules may create guards.
    allow: ['src/modules/auth/**', 'src/modules/authz/**'],
    pattern: {
      group: ['**/lib/route-access'],
      importNames: ['markGuard'],
      message: 'Guards come from the auth/authz modules only.',
    },
  },
  {
    // Access objects: only the authorization module wires the guard factory.
    allow: ['src/modules/authz/**'],
    pattern: {
      group: ['**/data-access/access'],
      importNames: ['createGymAccessGuards'],
      message: 'Use authz.requireGymAccess.',
    },
  },
];

const RAW_SQL = {
  allow: ['src/data-access/**', 'src/modules/auth/**', 'src/modules/authz/**'],
  selector:
    'MemberExpression[property.name=/^\\$(queryRaw|queryRawUnsafe|executeRaw|executeRawUnsafe|transaction)$/]',
  message: 'Raw SQL and transactions belong in src/data-access (M4).',
};

function rulesFor(zone) {
  const active = IMPORT_RESTRICTIONS.filter((r) => !zone || !r.allow.includes(zone));
  const rules = {
    '@typescript-eslint/no-restricted-imports': [
      'error',
      {
        paths: active.filter((r) => r.path).map((r) => r.path),
        patterns: active.filter((r) => r.pattern).map((r) => r.pattern),
      },
    ],
  };
  if (!zone || !RAW_SQL.allow.includes(zone)) {
    rules['no-restricted-syntax'] = [
      'error',
      { selector: RAW_SQL.selector, message: RAW_SQL.message },
    ];
  } else {
    rules['no-restricted-syntax'] = 'off';
  }
  return rules;
}

export default [
  ...base,
  { files: ['src/**/*.ts'], rules: rulesFor(undefined) },
  ...ZONES.map((zone) => ({ files: [zone], rules: rulesFor(zone) })),
];
