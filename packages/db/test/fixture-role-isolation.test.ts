/**
 * Isolation of the TEST-ONLY fixture role (gym_test_fixtures), approved design 2026-11-22.
 *
 * Roles are cluster-wide, so this checks the whole cluster:
 *   Phase A  one admin connection: database privileges, pg_shdepend (all databases), memberships
 *   Phase B  one admin connection PER accessible database: local object privileges
 *   Phase C  real connection attempts as the fixture role
 * plus the fixture-table allow-list, schema completeness, startup rejection and source scans.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertRestrictedRuntimeRole, UnsafeDatabaseRoleError } from '../src';
import { createPrismaClient } from '../src/client-factory';
import { connect, requireEnv } from './helpers';

const ROLE = 'gym_test_fixtures';
const TEST_DB = 'gym_platform_test';
const DEV_DB = 'gym_platform';

/** Fixture-table allow-list (must match packages/db/sql/test-fixtures-role.sql). */
const FIXTURE_TABLES: Record<string, string[]> = {
  gyms: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  gym_memberships: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  gym_membership_roles: ['DELETE', 'INSERT', 'SELECT'],
};
/** RLS tables deliberately NOT fixture-accessible. Every RLS table must be in one of the two. */
const EXCLUDED_RLS_TABLES: string[] = [
  // Append-only; written only through audit_record. Tests read it via the admin connection.
  'audit_log',
];

const REPO_ROOT = join(process.cwd(), '..', '..');

let admin: pg.Client;
let databases: { name: string; connect: boolean; temporary: boolean }[] = [];

beforeAll(async () => {
  admin = await connect('ADMIN_DATABASE_URL', TEST_DB);
  const { rows } = await admin.query(
    `SELECT datname AS name,
            has_database_privilege($1, datname, 'CONNECT') AS connect,
            has_database_privilege($1, datname, 'TEMPORARY') AS temporary
     FROM pg_database WHERE datallowconn ORDER BY datname`,
    [ROLE],
  );
  databases = rows;
});
afterAll(async () => admin?.end());

describe('Phase A: cluster-wide checks', () => {
  it('the role has exactly the approved attributes', async () => {
    const { rows } = await admin.query(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreatedb, rolcreaterole, rolreplication
       FROM pg_roles WHERE rolname = $1`,
      [ROLE],
    );
    expect(rows[0]).toEqual({
      rolcanlogin: true,
      rolsuper: false,
      rolbypassrls: false,
      rolinherit: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
    });
  });

  it('can connect to the test database (no TEMPORARY) and never to the dev database', () => {
    const test = databases.find((d) => d.name === TEST_DB);
    expect(test).toEqual({ name: TEST_DB, connect: true, temporary: false });
    const dev = databases.find((d) => d.name === DEV_DB);
    if (dev) expect(dev).toEqual({ name: DEV_DB, connect: false, temporary: false });
  });

  it('holds no explicit database grant except CONNECT on the test database', async () => {
    const { rows } = await admin.query(
      `SELECT d.datname, a.privilege_type
       FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
       WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
      [ROLE],
    );
    expect(rows).toEqual([{ datname: TEST_DB, privilege_type: 'CONNECT' }]);
  });

  it('pg_shdepend (all databases): only the approved grants and policies, owns nothing', async () => {
    const { rows } = await admin.query(
      `SELECT CASE WHEN s.dbid = 0 THEN '(shared)' ELSE d.datname END AS db,
              s.classid::regclass::text AS catalog, s.deptype
       FROM pg_shdepend s LEFT JOIN pg_database d ON d.oid = s.dbid
       WHERE s.refclassid = 'pg_authid'::regclass
         AND s.refobjid = (SELECT oid FROM pg_roles WHERE rolname = $1)
       ORDER BY 1, 2, 3`,
      [ROLE],
    );
    const summary = rows.map((r) => `${r.db}|${r.catalog}|${r.deptype}`);
    expect(summary.filter((s) => s.endsWith('|o'))).toEqual([]); // owns nothing anywhere
    expect([...new Set(summary.map((s) => s.split('|')[0]))].sort()).toEqual(['(shared)', TEST_DB]);
    expect(summary.sort()).toEqual(
      [
        '(shared)|pg_database|a', // CONNECT on gym_platform_test
        `${TEST_DB}|pg_class|a`,
        `${TEST_DB}|pg_class|a`,
        `${TEST_DB}|pg_class|a`, // the three allow-listed tables
        `${TEST_DB}|pg_namespace|a`, // schema public USAGE
        `${TEST_DB}|pg_policy|r`,
        `${TEST_DB}|pg_policy|r`,
        `${TEST_DB}|pg_policy|r`, // the three fixtures_all policies
      ].sort(),
    );
  });

  it('is in no role membership, in either direction', async () => {
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM pg_auth_members
       WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = $1)
          OR member = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
      [ROLE],
    );
    expect(rows[0].n).toBe(0);
    for (const other of ['gym_app', 'gym_migrator', 'gym_auth_reader', 'postgres']) {
      const res = await admin.query(
        `SELECT pg_has_role($1, $2, 'MEMBER') AS member, pg_has_role($1, $2, 'USAGE') AS usage`,
        [ROLE, other],
      );
      expect(res.rows[0], other).toEqual({ member: false, usage: false });
    }
  });
});

describe('Phase B: object privileges inside every database the role can reach', () => {
  it('has no access to permanent objects anywhere except the allow-list (PUBLIC + memberships included)', async () => {
    const reachable = databases.filter((d) => d.connect);
    expect(reachable.map((d) => d.name)).toContain(TEST_DB);
    for (const db of reachable) {
      const local = await connect('ADMIN_DATABASE_URL', db.name);
      try {
        const schemas = await local.query(
          `SELECT nspname, has_schema_privilege($1, oid, 'CREATE') AS can_create,
                  has_schema_privilege($1, oid, 'USAGE') AS can_use
           FROM pg_namespace
           WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND nspname NOT LIKE 'pg_temp%' AND nspname NOT LIKE 'pg_toast_temp%'`,
          [ROLE],
        );
        for (const s of schemas.rows) {
          expect(s.can_create, `${db.name}.${s.nspname} CREATE`).toBe(false);
          if (s.nspname !== 'public')
            expect(s.can_use, `${db.name}.${s.nspname} USAGE`).toBe(false);
        }

        const tables = await local.query(
          `SELECT c.relname, n.nspname,
                  array_remove(ARRAY[
                    CASE WHEN has_table_privilege($1, c.oid, 'SELECT') THEN 'SELECT' END,
                    CASE WHEN has_table_privilege($1, c.oid, 'INSERT') THEN 'INSERT' END,
                    CASE WHEN has_table_privilege($1, c.oid, 'UPDATE') THEN 'UPDATE' END,
                    CASE WHEN has_table_privilege($1, c.oid, 'DELETE') THEN 'DELETE' END,
                    CASE WHEN has_table_privilege($1, c.oid, 'TRUNCATE') THEN 'TRUNCATE' END,
                    CASE WHEN has_table_privilege($1, c.oid, 'REFERENCES') THEN 'REFERENCES' END,
                    CASE WHEN has_table_privilege($1, c.oid, 'TRIGGER') THEN 'TRIGGER' END,
                    CASE WHEN has_any_column_privilege($1, c.oid, 'SELECT') THEN 'COLUMN_SELECT' END
                  ], NULL)::text[] AS privileges
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r','p','v','m','f')
             AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_t%'`,
          [ROLE],
        );
        for (const t of tables.rows) {
          const allowed =
            db.name === TEST_DB && t.nspname === 'public' ? FIXTURE_TABLES[t.relname] : undefined;
          const expected = allowed ? [...allowed, 'COLUMN_SELECT'].sort() : [];
          expect([...t.privileges].sort(), `${db.name}.${t.nspname}.${t.relname}`).toEqual(
            expected,
          );
        }

        const sequences = await local.query(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'S' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND (has_sequence_privilege($1, c.oid, 'USAGE') OR has_sequence_privilege($1, c.oid, 'SELECT')
               OR has_sequence_privilege($1, c.oid, 'UPDATE'))`,
          [ROLE],
        );
        expect(sequences.rows, `${db.name} sequences`).toEqual([]);

        const functions = await local.query(
          `SELECT p.proname, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND has_function_privilege($1, p.oid, 'EXECUTE')`,
          [ROLE],
        );
        const gymDatabase = db.name === TEST_DB || db.name === DEV_DB;
        for (const f of functions.rows) {
          // SECURITY DEFINER functions: never. In the gym databases: no function at all
          // (all of ours revoke PUBLIC). Elsewhere, ordinary functions executable through
          // PostgreSQL's default PUBLIC EXECUTE run with the caller's own (empty) privileges.
          expect(f.prosecdef, `${db.name}.${f.proname} SECURITY DEFINER`).toBe(false);
          expect(gymDatabase, `${db.name}.${f.proname} executable`).toBe(false);
        }

        const policies = await local.query(
          `SELECT tablename FROM pg_policies WHERE $1 = ANY(roles) ORDER BY tablename`,
          [ROLE],
        );
        expect(
          policies.rows.map((r) => r.tablename),
          `${db.name} policies`,
        ).toEqual(db.name === TEST_DB ? Object.keys(FIXTURE_TABLES).sort() : []);

        const owned = await local.query(
          `SELECT 'class' AS kind FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)
           UNION ALL SELECT 'schema' FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = $1)
           UNION ALL SELECT 'function' FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = $1)
           UNION ALL SELECT 'type' FROM pg_type WHERE typowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
          [ROLE],
        );
        expect(owned.rows, `${db.name} owned objects`).toEqual([]);
      } finally {
        await local.end();
      }
    }
  });

  it('every RLS table in the test database is classified (fixture-accessible or excluded)', async () => {
    const { rows } = await admin.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity ORDER BY c.relname`,
    );
    const classified = new Set([...Object.keys(FIXTURE_TABLES), ...EXCLUDED_RLS_TABLES]);
    const unclassified = rows.map((r) => r.relname).filter((t) => !classified.has(t));
    expect(unclassified, 'add new RLS tables to FIXTURE_TABLES or EXCLUDED_RLS_TABLES').toEqual([]);
  });

  it('explicit grants in the test database are exactly the allow-list', async () => {
    const { rows } = await admin.query(
      `SELECT c.relname, array_agg(a.privilege_type ORDER BY a.privilege_type)::text[] AS privileges
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
       GROUP BY c.relname ORDER BY c.relname`,
      [ROLE],
    );
    expect(Object.fromEntries(rows.map((r) => [r.relname, r.privileges]))).toEqual(FIXTURE_TABLES);
  });
});

describe('Phase C: real connection attempts as the fixture role', () => {
  const asFixtures = async (database: string) => {
    const url = new URL(requireEnv('TEST_FIXTURES_DATABASE_URL'));
    url.pathname = `/${database}`;
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return client;
  };

  it('cannot connect to the dev database', async () => {
    if (!databases.some((d) => d.name === DEV_DB)) return; // CI has no dev database
    await expect(asFixtures(DEV_DB)).rejects.toThrow(/permission denied for database/);
  });

  it('in every reachable database: no permanent DDL, no access to permanent tables', async () => {
    for (const db of databases.filter((d) => d.connect)) {
      const client = await asFixtures(db.name);
      try {
        await expect(
          client.query('CREATE TABLE public.fixture_probe (i int)'),
          db.name,
        ).rejects.toThrow(/permission denied for schema public/);
        if (db.name !== TEST_DB) {
          const inspector = await connect('ADMIN_DATABASE_URL', db.name);
          const { rows } = await inspector.query(
            `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_t%'`,
          );
          await inspector.end();
          for (const table of rows) {
            await expect(
              client.query(`SELECT 1 FROM ${table.name} LIMIT 1`),
              `${db.name} ${table.name}`,
            ).rejects.toThrow(/permission denied/);
          }
        }
        // TEMPORARY: only where PUBLIC grants it (not in the test database).
        const temp = client.query('CREATE TEMP TABLE fixture_temp_probe (i int)');
        if (db.temporary) {
          await expect(temp, `${db.name} temp`).resolves.toBeDefined();
          const { rows } = await client.query(
            `SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relname = 'fixture_temp_probe'`,
          );
          expect(
            rows.every((r) => r.nspname.startsWith('pg_temp')),
            `${db.name} temp schema`,
          ).toBe(true);
        } else {
          await expect(temp, `${db.name} temp`).rejects.toThrow(
            /permission denied to create temporary tables/,
          );
        }
      } finally {
        await client.end();
      }
    }
  });

  it('in the test database: allow-listed tables readable, everything else denied', async () => {
    const client = await asFixtures(TEST_DB);
    try {
      for (const table of Object.keys(FIXTURE_TABLES)) {
        await expect(
          client.query(`SELECT 1 FROM public.${table} LIMIT 1`),
          table,
        ).resolves.toBeDefined();
      }
      for (const table of ['users', 'sessions', 'accounts', 'platform_admins', 'two_factors']) {
        await expect(client.query(`SELECT 1 FROM public.${table} LIMIT 1`), table).rejects.toThrow(
          /permission denied/,
        );
      }
      await expect(client.query('TRUNCATE public.gyms CASCADE')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await client.end();
    }
  });

  it('the API startup check refuses to run as the fixture role', async () => {
    const db = createPrismaClient({ connectionString: requireEnv('TEST_FIXTURES_DATABASE_URL') });
    try {
      await expect(assertRestrictedRuntimeRole(db)).rejects.toBeInstanceOf(UnsafeDatabaseRoleError);
    } finally {
      await db.$disconnect();
    }
  });
});

describe('source scans', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (['node_modules', 'generated', '.next', 'dist', '.turbo'].includes(entry)) return [];
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  const sourceDirs = ['apps', 'packages'].flatMap((top) =>
    readdirSync(join(REPO_ROOT, top)).map((p) => join(REPO_ROOT, top, p, 'src')),
  );
  const sourceFiles = sourceDirs
    .filter((d) => {
      try {
        return statSync(d).isDirectory();
      } catch {
        return false;
      }
    })
    .flatMap(walk)
    .filter((f) => /\.(ts|tsx|mts|js|mjs)$/.test(f));

  it('production migrations contain no fixture role, grants or policies', () => {
    const dir = join(REPO_ROOT, 'packages/db/prisma/migrations');
    for (const file of walk(dir).filter((f) => f.endsWith('.sql'))) {
      expect(readFileSync(file, 'utf8'), relative(REPO_ROOT, file)).not.toMatch(
        /gym_test_fixtures|fixtures_all/,
      );
    }
  });

  it('ADMIN_DATABASE_URL never appears in application or package source', () => {
    expect(sourceFiles.length).toBeGreaterThan(10);
    const offenders = sourceFiles.filter((f) =>
      readFileSync(f, 'utf8').includes('ADMIN_DATABASE_URL'),
    );
    expect(offenders.map((f) => relative(REPO_ROOT, f))).toEqual([]);
  });

  it('ADMIN_DATABASE_URL is never in an app runtime .env file, and runtime scripts never load test env files', () => {
    // Runtime env files are what `dev` / `start` load (security review M-A-1). Test-only
    // `.env.test` files are deliberately not in this list.
    const runtimeEnvNames = ['.env', '.env.local', '.env.development', '.env.production'];
    const appsDir = join(REPO_ROOT, 'apps');
    const offenders: string[] = [];
    const runtimeScripts: string[] = [];
    for (const app of readdirSync(appsDir)) {
      for (const name of runtimeEnvNames) {
        const file = join(appsDir, app, name);
        let text = '';
        try {
          text = readFileSync(file, 'utf8');
        } catch {
          continue; // file does not exist (normal in CI)
        }
        if (/^\s*ADMIN_DATABASE_URL\s*=/m.test(text)) offenders.push(relative(REPO_ROOT, file));
      }
      let scripts: Record<string, string> = {};
      try {
        scripts =
          (
            JSON.parse(readFileSync(join(appsDir, app, 'package.json'), 'utf8')) as {
              scripts?: Record<string, string>;
            }
          ).scripts ?? {};
      } catch {
        continue;
      }
      for (const [name, command] of Object.entries(scripts)) {
        if (!['dev', 'start', 'test:e2e', 'seed:super-admin'].includes(name)) continue;
        runtimeScripts.push(`${app}:${name}`);
        if (/\.env\.test\b/.test(command))
          offenders.push(`${app} script "${name}" loads .env.test`);
      }
    }
    expect(runtimeScripts).toContain('api:start');
    expect(offenders).toEqual([]);
  });

  it('the tenant context is never set at session level', () => {
    const offenders = sourceFiles.filter((f) => {
      const text = readFileSync(f, 'utf8');
      return (
        /set_config\(\s*'app\.[^']+'\s*,[^)]*,\s*false\s*\)/i.test(text) ||
        /\bSET\s+(SESSION\s+)?app\./i.test(text)
      );
    });
    expect(offenders.map((f) => relative(REPO_ROOT, f))).toEqual([]);
  });
});
