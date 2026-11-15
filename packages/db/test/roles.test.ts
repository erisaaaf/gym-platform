/**
 * Database security foundation tests (TD-022, prerequisite for TD-006 RLS).
 *
 * These verify the role setup in packages/db/sql/setup-roles.sql. If any of these fail,
 * Row-Level Security in Phase 2 could be silently bypassed.
 *
 * Requires the local database: `pnpm db:up`.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy packages/db/.env.example to .env.`);
  return value;
}

describe('database roles', () => {
  let app: pg.Client;
  let migrator: pg.Client;

  beforeAll(async () => {
    app = new pg.Client({ connectionString: requireEnv('TEST_APP_DATABASE_URL') });
    migrator = new pg.Client({ connectionString: requireEnv('TEST_DATABASE_URL') });
    await Promise.all([app.connect(), migrator.connect()]);
  });

  afterAll(async () => {
    await Promise.all([app?.end(), migrator?.end()]);
  });

  it('runtime role is not a superuser and cannot bypass RLS', async () => {
    const { rows } = await app.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('runtime role cannot create tables (no DDL)', async () => {
    await expect(app.query('CREATE TABLE should_not_exist (id int)')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('runtime role does not own the schema', async () => {
    const { rows } = await app.query<{ owner: string }>(
      "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'public'",
    );
    expect(rows[0]?.owner).toBe('gym_migrator');
  });

  it('runtime role cannot read or tamper with the migration history (requires migrations applied)', async () => {
    await expect(app.query('SELECT count(*) FROM _prisma_migrations')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('migrator role cannot bypass RLS either', async () => {
    const { rows } = await migrator.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('tables created by the migrator are readable and writable by the runtime role', async () => {
    const table = `phase1_privilege_probe_${Date.now()}`;
    await migrator.query(`CREATE TABLE ${table} (id int PRIMARY KEY)`);
    try {
      await app.query(`INSERT INTO ${table} (id) VALUES (1)`);
      const { rows } = await app.query<{ id: number }>(`SELECT id FROM ${table}`);
      expect(rows).toEqual([{ id: 1 }]);
      // ...but the runtime role cannot change its structure or drop it.
      await expect(app.query(`DROP TABLE ${table}`)).rejects.toThrow(/must be owner/);
      await expect(app.query(`ALTER TABLE ${table} ADD COLUMN x int`)).rejects.toThrow(
        /must be owner/,
      );
    } finally {
      await migrator.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });
});
