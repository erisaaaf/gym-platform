/**
 * Privilege tests for the tenancy objects (approved privilege matrix, Phase 2 Step 1).
 * Catalog inspection runs as the superuser through ADMIN_DATABASE_URL (test harness only).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from './helpers';

let admin: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  [admin, app] = await Promise.all([
    connect('ADMIN_DATABASE_URL'),
    connect('TEST_APP_DATABASE_URL'),
  ]);
});
afterAll(async () => Promise.all([admin?.end(), app?.end()]));

const TENANCY_TABLES = ['gyms', 'gym_memberships', 'gym_membership_roles'];
const LOOKUP_FUNCTIONS = ['auth_active_gym_roles', 'auth_active_roles_any_gym'];
const ALL_FUNCTIONS = [...LOOKUP_FUNCTIONS, 'app_current_gym_id'];
const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
];

async function tablePrivileges(role: string, table: string) {
  const granted: string[] = [];
  for (const privilege of TABLE_PRIVILEGES) {
    const { rows } = await admin.query('SELECT has_table_privilege($1, $2, $3) AS ok', [
      role,
      `public.${table}`,
      privilege,
    ]);
    if (rows[0].ok) granted.push(privilege);
  }
  return granted;
}

describe('gym_auth_reader (function owner)', () => {
  it('has exactly the approved attributes', async () => {
    const { rows } = await admin.query(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreatedb, rolcreaterole, rolreplication
       FROM pg_roles WHERE rolname = 'gym_auth_reader'`,
    );
    expect(rows[0]).toEqual({
      rolcanlogin: false,
      rolsuper: false,
      rolbypassrls: false,
      rolinherit: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
    });
  });

  it('has schema USAGE but not CREATE, and only SELECT on the tenancy tables', async () => {
    const { rows } = await admin.query(
      `SELECT has_schema_privilege('gym_auth_reader', 'public', 'USAGE') AS usage,
              has_schema_privilege('gym_auth_reader', 'public', 'CREATE') AS create`,
    );
    expect(rows[0]).toEqual({ usage: true, create: false });
    for (const table of TENANCY_TABLES) {
      expect(await tablePrivileges('gym_auth_reader', table), table).toEqual(['SELECT']);
    }
  });

  it('has no privileges on any other table', async () => {
    const { rows } = await admin.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND NOT (c.relname = ANY($1))
         AND (has_table_privilege('gym_auth_reader', c.oid, 'SELECT')
           OR has_table_privilege('gym_auth_reader', c.oid, 'INSERT')
           OR has_table_privilege('gym_auth_reader', c.oid, 'UPDATE')
           OR has_table_privilege('gym_auth_reader', c.oid, 'DELETE'))`,
      [TENANCY_TABLES],
    );
    expect(rows).toEqual([]);
  });

  it('the runtime role is not a member of it and cannot SET ROLE to it', async () => {
    const { rows } = await admin.query(
      `SELECT pg_has_role('gym_app', 'gym_auth_reader', 'MEMBER') AS member,
              pg_has_role('gym_app', 'gym_auth_reader', 'USAGE') AS usage`,
    );
    expect(rows[0]).toEqual({ member: false, usage: false });
    await expect(app.query('SET ROLE gym_auth_reader')).rejects.toThrow(/permission denied/);
  });

  it('only the migrator is a member (SET only, no inherited privileges)', async () => {
    const { rows } = await admin.query(
      `SELECT m.rolname AS member, am.inherit_option, am.set_option
       FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
       WHERE r.rolname = 'gym_auth_reader'`,
    );
    expect(rows).toEqual([{ member: 'gym_migrator', inherit_option: false, set_option: true }]);
  });
});

describe('runtime role (gym_app) on the tenancy tables', () => {
  it('has SELECT only', async () => {
    for (const table of TENANCY_TABLES) {
      expect(await tablePrivileges('gym_app', table), table).toEqual(['SELECT']);
    }
  });
});

describe('functions', () => {
  it('are owned, pinned and typed exactly as designed', async () => {
    const { rows } = await admin.query(
      `SELECT proname, pg_get_userbyid(proowner) AS owner, prosecdef, proconfig, prosrc
       FROM pg_proc WHERE proname = ANY($1) ORDER BY proname`,
      [ALL_FUNCTIONS],
    );
    expect(rows.map((r) => [r.proname, r.owner, r.prosecdef])).toEqual([
      ['app_current_gym_id', 'gym_migrator', false],
      ['auth_active_gym_roles', 'gym_auth_reader', true],
      ['auth_active_roles_any_gym', 'gym_auth_reader', true],
    ]);
    for (const row of rows) {
      expect(row.proconfig, row.proname).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(row.prosrc, row.proname).not.toMatch(/\bEXECUTE\b|format\s*\(/i);
    }
  });

  it('PUBLIC has no EXECUTE (ACL inspection, including a NULL/default ACL)', async () => {
    const { rows } = await admin.query(
      `SELECT p.proname FROM pg_proc p
       CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.proname = ANY($1) AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'`,
      [ALL_FUNCTIONS],
    );
    expect(rows).toEqual([]);
  });

  it('only gym_app (and the owner) may execute them', async () => {
    const { rows } = await admin.query(
      `SELECT p.proname, array_agg(pg_get_userbyid(a.grantee) ORDER BY pg_get_userbyid(a.grantee))::text[] AS grantees
       FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.proname = ANY($1) AND a.privilege_type = 'EXECUTE'
       GROUP BY p.proname ORDER BY p.proname`,
      [ALL_FUNCTIONS],
    );
    expect(rows).toEqual([
      // gym_audit_writer: audit_record checks that no gym context is set (Phase 2 Step 2).
      { proname: 'app_current_gym_id', grantees: ['gym_app', 'gym_audit_writer', 'gym_migrator'] },
      { proname: 'auth_active_gym_roles', grantees: ['gym_app', 'gym_auth_reader'] },
      { proname: 'auth_active_roles_any_gym', grantees: ['gym_app', 'gym_auth_reader'] },
    ]);
  });

  it('a fresh unprivileged role cannot execute any of them (behavioural check)', async () => {
    const calls = [
      'SELECT public.app_current_gym_id()',
      'SELECT public.auth_active_gym_roles(gen_random_uuid(), gen_random_uuid())',
      'SELECT public.auth_active_roles_any_gym(gen_random_uuid())',
    ];
    for (const sql of calls) {
      await admin.query('BEGIN');
      try {
        await admin.query('CREATE ROLE tmp_probe_no_privileges NOLOGIN');
        await admin.query('GRANT USAGE ON SCHEMA public TO tmp_probe_no_privileges');
        await admin.query('SET ROLE tmp_probe_no_privileges');
        await expect(admin.query(sql), sql).rejects.toThrow(/permission denied for function/);
      } finally {
        await admin.query('ROLLBACK'); // removes the probe role again
      }
    }
  });
});
