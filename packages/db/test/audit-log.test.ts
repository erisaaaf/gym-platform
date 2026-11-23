/**
 * Audit log tests (Phase 2 Step 2, docs/AUDIT_LOG_DESIGN.md). Real PostgreSQL.
 *
 *   app    gym_app (the runtime role): every write and RLS assertion
 *   admin  superuser via ADMIN_DATABASE_URL: inspection only (catalogs, rows by request_id)
 *   migrator / fixtures: users, sessions and gyms for the scenarios
 *
 * Audit rows are NEVER deleted (append-only, no test exception). Each test uses fresh users and
 * unique request IDs, and asserts only on its own rows.
 */
import { createHash, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActorContextError, withActorContext, type DatabaseClient } from '../src';
import { PrismaClient } from '../src/generated/prisma/client';
import { connect, createGym, createUser, requireEnv } from './helpers';

let app: pg.Client;
let admin: pg.Client;
let migrator: pg.Client;
let fixtures: pg.Client;
let singleConnection: DatabaseClient;

beforeAll(async () => {
  [app, admin, migrator, fixtures] = await Promise.all([
    connect('TEST_APP_DATABASE_URL'),
    connect('ADMIN_DATABASE_URL'),
    connect('TEST_DATABASE_URL'),
    connect('TEST_FIXTURES_DATABASE_URL'),
  ]);
  singleConnection = new PrismaClient({
    adapter: new PrismaPg({ connectionString: requireEnv('TEST_APP_DATABASE_URL'), max: 1 }),
  }) as unknown as DatabaseClient;
});
afterAll(async () => {
  await singleConnection?.$disconnect();
  await Promise.all([app?.end(), admin?.end(), migrator?.end(), fixtures?.end()]);
});

const hashToken = () => 'sha256:' + createHash('sha256').update(randomUUID()).digest('base64url');

/** A user with one session (written by the migrator: sessions/users have no RLS). */
async function userWithSession() {
  const userId = await createUser(migrator);
  const sessionId = randomUUID();
  await migrator.query(
    `INSERT INTO sessions (id, token, user_id, expires_at, updated_at)
     VALUES ($1, $2, $3, now() + interval '1 hour', now())`,
    [sessionId, hashToken(), userId],
  );
  return { userId, sessionId };
}

/** Calls audit_record as gym_app inside one transaction with the given settings. */
async function record(options: {
  actor?: string | null;
  gym?: string | null;
  scope?: string;
  action?: string;
  targetType?: string;
  targetId: string | null;
  metadata?: unknown;
  requestId?: string;
}) {
  const requestId = options.requestId ?? randomUUID();
  await app.query('BEGIN');
  try {
    if (options.actor)
      await app.query("SELECT set_config('app.current_actor_id', $1, true)", [options.actor]);
    if (options.gym)
      await app.query("SELECT set_config('app.current_gym_id', $1, true)", [options.gym]);
    const { rows } = await app.query(
      'SELECT audit_record($1::audit_scope, $2::audit_action, $3, $4::uuid, $5::uuid, $6::jsonb) AS id',
      [
        options.scope ?? 'ACCOUNT',
        options.action ?? 'SESSION_REVOKED',
        options.targetType ?? 'session',
        options.targetId,
        requestId,
        JSON.stringify(options.metadata ?? { current: false }),
      ],
    );
    await app.query('COMMIT');
    return { id: rows[0].id as string, requestId };
  } catch (error) {
    await app.query('ROLLBACK');
    throw error;
  }
}

const rowsFor = async (requestId: string) =>
  (await admin.query('SELECT * FROM audit_log WHERE request_id = $1', [requestId])).rows;

describe('audit_record: valid ACCOUNT events', () => {
  it('records SESSION_REVOKED with database-generated id/time, USER actor from the context', async () => {
    const { userId, sessionId } = await userWithSession();
    const before = Date.now();
    const { id, requestId } = await record({
      actor: userId,
      targetId: sessionId,
      metadata: { current: true },
    });
    const [row] = await rowsFor(requestId);
    expect(row.id).toBe(id); // returned ID = inserted ID
    expect(row).toMatchObject({
      scope: 'ACCOUNT',
      gym_id: null,
      actor_type: 'USER',
      actor_user_id: userId,
      actor_membership_id: null,
      action: 'SESSION_REVOKED',
      target_type: 'session',
      target_id: sessionId,
      metadata: { current: true },
    });
    expect(new Date(row.occurred_at).getTime()).toBeGreaterThanOrEqual(before - 5_000);
  });

  it('records OTHER_SESSIONS_REVOKED, including count 0', async () => {
    const { userId, sessionId } = await userWithSession();
    for (const count of [0, 3]) {
      const { requestId } = await record({
        actor: userId,
        action: 'OTHER_SESSIONS_REVOKED',
        targetId: sessionId,
        metadata: { count },
      });
      expect((await rowsFor(requestId))[0].metadata).toEqual({ count });
    }
  });
});

describe('audit_record: rejections', () => {
  const rejects = async (options: Parameters<typeof record>[0], pattern: RegExp) => {
    const requestId = randomUUID();
    await expect(record({ ...options, requestId })).rejects.toThrow(pattern);
    expect(await rowsFor(requestId)).toEqual([]); // nothing written
  };

  it('requires an actor context', async () => {
    const { sessionId } = await userWithSession();
    await rejects({ actor: null, targetId: sessionId }, /actor context is not set/);
  });

  it('rejects GYM and PLATFORM scopes and any gym context', async () => {
    const { userId, sessionId } = await userWithSession();
    await rejects(
      { actor: userId, scope: 'GYM', targetId: sessionId },
      /scope GYM is not supported/,
    );
    await rejects(
      { actor: userId, scope: 'PLATFORM', targetId: sessionId },
      /scope PLATFORM is not supported/,
    );
    const gym = await createGym(fixtures);
    await rejects(
      { actor: userId, gym, targetId: sessionId },
      /must not be written inside a gym context/,
    );
  });

  it('rejects every reserved action', async () => {
    const { userId, sessionId } = await userWithSession();
    for (const action of [
      'GYM_CREATED',
      'GYM_STATUS_CHANGED',
      'MEMBERSHIP_INVITED',
      'MEMBERSHIP_ACTIVATED',
      'MEMBERSHIP_DISABLED',
      'ROLE_GRANTED',
      'ROLE_REVOKED',
      'OWNER_CHANGED',
      'SENSITIVE_ACTION_DENIED',
      'SUPPORT_ACCESS_STARTED',
      'SUPPORT_ACCESS_ENDED',
      'AUDIT_RETENTION_PURGED',
    ]) {
      await rejects({ actor: userId, action, targetId: sessionId }, /is not supported yet/);
    }
  });

  it('rejects a wrong target type or a missing target', async () => {
    const { userId, sessionId } = await userWithSession();
    await rejects(
      { actor: userId, targetType: 'user', targetId: sessionId },
      /target must be a session/,
    );
    await rejects({ actor: userId, targetId: null }, /target must be a session/);
  });

  it("rejects another user's session and non-existent sessions (database-side ownership)", async () => {
    const victim = await userWithSession();
    const attacker = await userWithSession();
    for (const action of ['SESSION_REVOKED', 'OTHER_SESSIONS_REVOKED']) {
      const metadata = action === 'SESSION_REVOKED' ? { current: false } : { count: 1 };
      await rejects(
        { actor: attacker.userId, action, targetId: victim.sessionId, metadata },
        /does not belong to the actor/,
      );
      await rejects(
        { actor: attacker.userId, action, targetId: randomUUID(), metadata },
        /does not belong to the actor/,
      );
    }
  });

  it('rejects unknown, missing and invalid metadata', async () => {
    const { userId, sessionId } = await userWithSession();
    const cases: [string, unknown][] = [
      ['SESSION_REVOKED', {}],
      ['SESSION_REVOKED', { current: 'yes' }],
      ['SESSION_REVOKED', { current: true, extra: 1 }],
      ['SESSION_REVOKED', { current: true, token: 'x' }],
      ['SESSION_REVOKED', []],
      ['OTHER_SESSIONS_REVOKED', { count: -1 }],
      ['OTHER_SESSIONS_REVOKED', { count: 1.5 }],
      ['OTHER_SESSIONS_REVOKED', { count: '2' }],
      ['OTHER_SESSIONS_REVOKED', { count: 1e12 }],
      ['OTHER_SESSIONS_REVOKED', { count: 1, current: true }],
      ['OTHER_SESSIONS_REVOKED', {}],
    ];
    for (const [action, metadata] of cases) {
      await rejects({ actor: userId, action, targetId: sessionId, metadata }, /metadata must be/);
    }
  });

  it('has no parameter for actor, gym, timestamp, id or actor type', async () => {
    const { rows } = await admin.query(
      `SELECT proargnames FROM pg_proc WHERE proname = 'audit_record'`,
    );
    expect(rows[0].proargnames).toEqual([
      'p_scope',
      'p_action',
      'p_target_type',
      'p_target_id',
      'p_request_id',
      'p_metadata',
    ]);
  });
});

describe('documented limitation (TD-006): the actor context is application-supplied', () => {
  it('a forged actor context that matches a real session owner IS accepted', async () => {
    // gym_app can set app.current_actor_id itself. The database only proves the claim is
    // consistent (the session belongs to the claimed user), not that the request came from them.
    const someoneElse = await userWithSession();
    const { requestId } = await record({
      actor: someoneElse.userId,
      targetId: someoneElse.sessionId,
    });
    expect((await rowsFor(requestId))[0].actor_user_id).toBe(someoneElse.userId);
  });
});

describe('append-only protections', () => {
  async function existingRow() {
    const { userId, sessionId } = await userWithSession();
    return record({ actor: userId, targetId: sessionId });
  }

  it('the runtime role cannot INSERT, UPDATE, DELETE or TRUNCATE directly', async () => {
    const { id } = await existingRow();
    for (const sql of [
      `INSERT INTO audit_log (scope, actor_type, actor_user_id, action, target_type) VALUES ('ACCOUNT', 'USER', gen_random_uuid(), 'SESSION_REVOKED', 'session')`,
      `UPDATE audit_log SET metadata = '{}' WHERE id = '${id}'`,
      `DELETE FROM audit_log WHERE id = '${id}'`,
      'TRUNCATE audit_log',
    ]) {
      await expect(app.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });

  it('UPDATE and DELETE are blocked by the trigger even for a superuser bypassing RLS', async () => {
    const { id, requestId } = await existingRow();
    await expect(
      admin.query(`UPDATE audit_log SET metadata = '{}' WHERE id = $1`, [id]),
    ).rejects.toThrow(/append-only: UPDATE/);
    await expect(admin.query('DELETE FROM audit_log WHERE id = $1', [id])).rejects.toThrow(
      /append-only: DELETE/,
    );
    expect(await rowsFor(requestId)).toHaveLength(1);
  });

  it('TRUNCATE is blocked for the table owner and the superuser', async () => {
    const { requestId } = await existingRow();
    await expect(migrator.query('TRUNCATE audit_log')).rejects.toThrow(/append-only: TRUNCATE/);
    await expect(admin.query('TRUNCATE audit_log')).rejects.toThrow(/append-only: TRUNCATE/);
    await expect(admin.query('TRUNCATE gyms CASCADE')).rejects.toThrow(/append-only: TRUNCATE/);
    expect(await rowsFor(requestId)).toHaveLength(1);
  });

  it('the owner (migrator) sees no rows (FORCE RLS without an owner policy)', async () => {
    await existingRow();
    expect((await migrator.query('SELECT 1 FROM audit_log')).rowCount).toBe(0);
  });
});

describe('scope isolation (RLS)', () => {
  it('ACCOUNT events are never visible to the runtime role, with or without a gym context', async () => {
    await (async () => {
      const { userId, sessionId } = await userWithSession();
      await record({ actor: userId, targetId: sessionId });
    })();
    expect((await app.query('SELECT 1 FROM audit_log')).rowCount).toBe(0);
    const gym = await createGym(fixtures);
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('app.current_gym_id', $1, true)", [gym]);
      expect((await app.query('SELECT 1 FROM audit_log')).rowCount).toBe(0);
    } finally {
      await app.query('ROLLBACK');
    }
  });
});

describe('roles and privileges', () => {
  const privileges = async (role: string) => {
    const out: string[] = [];
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      const { rows } = await admin.query(
        "SELECT has_table_privilege($1, 'public.audit_log', $2) AS ok",
        [role, p],
      );
      if (rows[0].ok) out.push(p);
    }
    return out;
  };

  it('gym_audit_writer: approved attributes, INSERT only, no SELECT policy, no schema CREATE', async () => {
    const { rows } = await admin.query(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreatedb, rolcreaterole, rolreplication
       FROM pg_roles WHERE rolname = 'gym_audit_writer'`,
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
    expect(await privileges('gym_audit_writer')).toEqual(['INSERT']);
    const policies = await admin.query(
      `SELECT policyname, cmd FROM pg_policies WHERE tablename = 'audit_log' AND 'gym_audit_writer' = ANY(roles)`,
    );
    expect(policies.rows).toEqual([{ policyname: 'audit_log_writer_insert', cmd: 'INSERT' }]);
    const schema = await admin.query(
      "SELECT has_schema_privilege('gym_audit_writer', 'public', 'CREATE') AS c",
    );
    expect(schema.rows[0].c).toBe(false);
  });

  it('gym_app: SELECT only on audit_log; cannot assume gym_audit_writer or gym_auth_reader', async () => {
    expect(await privileges('gym_app')).toEqual(['SELECT']);
    for (const role of ['gym_audit_writer', 'gym_auth_reader']) {
      const { rows } = await admin.query(
        "SELECT pg_has_role('gym_app', $1, 'MEMBER') AS m, pg_has_role('gym_app', $1, 'USAGE') AS u",
        [role],
      );
      expect(rows[0], role).toEqual({ m: false, u: false });
      await expect(app.query(`SET ROLE ${role}`), role).rejects.toThrow(/permission denied/);
    }
  });

  it('only the migrator is a member of gym_audit_writer (SET only, no inherited privileges)', async () => {
    const { rows } = await admin.query(
      `SELECT m.rolname AS member, am.inherit_option, am.set_option FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
       WHERE r.rolname = 'gym_audit_writer'`,
    );
    expect(rows).toEqual([{ member: 'gym_migrator', inherit_option: false, set_option: true }]);
  });

  it('gym_auth_reader can read only sessions.id and sessions.user_id (never the token)', async () => {
    const { rows } = await admin.query(
      `SELECT attname FROM pg_attribute
       WHERE attrelid = 'public.sessions'::regclass AND attnum > 0 AND NOT attisdropped
         AND has_column_privilege('gym_auth_reader', 'public.sessions', attname, 'SELECT')
       ORDER BY attname`,
    );
    expect(rows.map((r) => r.attname)).toEqual(['id', 'user_id']);
    for (const p of ['INSERT', 'UPDATE', 'DELETE']) {
      const r = await admin.query(
        "SELECT has_table_privilege('gym_auth_reader', 'public.sessions', $1) AS ok",
        [p],
      );
      expect(r.rows[0].ok, p).toBe(false);
    }
  });

  it('functions: owners, SECURITY DEFINER, pinned search_path, no dynamic SQL, no RETURNING', async () => {
    const { rows } = await admin.query(
      `SELECT proname, pg_get_userbyid(proowner) AS owner, prosecdef, proconfig, prosrc FROM pg_proc
       WHERE proname IN ('audit_record', 'auth_session_owned_by', 'app_current_actor_id', 'audit_log_reject_change')
       ORDER BY proname`,
    );
    expect(rows.map((r) => [r.proname, r.owner, r.prosecdef])).toEqual([
      ['app_current_actor_id', 'gym_migrator', false],
      ['audit_log_reject_change', 'gym_migrator', false],
      ['audit_record', 'gym_audit_writer', true],
      ['auth_session_owned_by', 'gym_auth_reader', true],
    ]);
    for (const r of rows) {
      expect(r.proconfig, r.proname).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(r.prosrc, r.proname).not.toMatch(/\bEXECUTE\b|format\s*\(/i);
    }
    expect(rows.find((r) => r.proname === 'audit_record').prosrc).not.toMatch(/\bRETURNING\b/i);
  });

  it('function EXECUTE grants are exactly as designed, and PUBLIC has none', async () => {
    const { rows } = await admin.query(
      `SELECT p.proname, array_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
                                   ORDER BY 1)::text[] AS grantees
       FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.proname IN ('audit_record', 'auth_session_owned_by', 'app_current_actor_id', 'audit_log_reject_change')
         AND a.privilege_type = 'EXECUTE'
       GROUP BY p.proname ORDER BY p.proname`,
    );
    const map = Object.fromEntries(rows.map((r) => [r.proname, [...r.grantees].sort()]));
    expect(map).toEqual({
      app_current_actor_id: ['gym_app', 'gym_audit_writer', 'gym_migrator'],
      audit_log_reject_change: ['gym_migrator'],
      audit_record: ['gym_app', 'gym_audit_writer'],
      auth_session_owned_by: ['gym_audit_writer', 'gym_auth_reader'],
    });
  });

  it('a fresh role without grants cannot execute the audit functions; gym_app cannot call the ownership check', async () => {
    for (const sql of [
      "SELECT public.audit_record('ACCOUNT', 'SESSION_REVOKED', 'session', gen_random_uuid(), NULL, '{}')",
      'SELECT public.auth_session_owned_by(gen_random_uuid(), gen_random_uuid())',
      'SELECT public.app_current_actor_id()',
    ]) {
      await admin.query('BEGIN');
      try {
        await admin.query('CREATE ROLE tmp_audit_probe NOLOGIN');
        await admin.query('GRANT USAGE ON SCHEMA public TO tmp_audit_probe');
        await admin.query('SET ROLE tmp_audit_probe');
        await expect(admin.query(sql), sql).rejects.toThrow(/permission denied for function/);
      } finally {
        await admin.query('ROLLBACK');
      }
    }
    await expect(
      app.query('SELECT auth_session_owned_by(gen_random_uuid(), gen_random_uuid())'),
    ).rejects.toThrow(/permission denied for function/);
  });

  it('no SYSTEM actor can be stored (CHECK constraint)', async () => {
    const { rows } = await admin.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_user_actor_only'`,
    );
    expect(rows[0].def).toMatch(/actor_type = 'USER'/);
  });
});

describe('withActorContext and atomicity (one connection)', () => {
  it('rejects invalid IDs before opening a transaction', async () => {
    await expect(
      withActorContext(singleConnection, { actorUserId: 'nope' }, async () => 1),
    ).rejects.toBeInstanceOf(ActorContextError);
    await expect(
      withActorContext(
        singleConnection,
        { actorUserId: randomUUID(), gymId: 'bad' },
        async () => 1,
      ),
    ).rejects.toBeInstanceOf(ActorContextError);
  });

  it('an error after audit_record rolls back both the session deletion and the audit row', async () => {
    const { userId, sessionId } = await userWithSession();
    const requestId = randomUUID();
    let pidInside = 0;
    await expect(
      withActorContext(singleConnection, { actorUserId: userId }, async (tx) => {
        pidInside = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        await tx.$queryRaw`SELECT public.audit_record('ACCOUNT', 'SESSION_REVOKED', 'session',
          ${sessionId}::uuid, ${requestId}::uuid, '{"current": false}'::jsonb)`;
        await tx.session.deleteMany({ where: { id: sessionId } });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await rowsFor(requestId)).toEqual([]);
    expect((await admin.query('SELECT 1 FROM sessions WHERE id = $1', [sessionId])).rowCount).toBe(
      1,
    );
    const after = await singleConnection.$queryRaw<{ pid: number; actor: string | null }[]>`
      SELECT pg_backend_pid() AS pid, current_setting('app.current_actor_id', true) AS actor`;
    expect(after[0]!.pid).toBe(pidInside); // same physical connection
    expect(after[0]!.actor).toBeFalsy(); // no leaked actor context
  });

  it('a failing audit_record rolls back the session deletion', async () => {
    const { userId, sessionId } = await userWithSession();
    await expect(
      withActorContext(singleConnection, { actorUserId: userId }, async (tx) => {
        await tx.session.deleteMany({ where: { id: sessionId } });
        await tx.$queryRaw`SELECT public.audit_record('ACCOUNT', 'SESSION_REVOKED', 'session',
          ${sessionId}::uuid, NULL, '{"current": false}'::jsonb)`; // row already deleted -> rejected
      }),
    ).rejects.toThrow(/does not belong to the actor/);
    expect((await admin.query('SELECT 1 FROM sessions WHERE id = $1', [sessionId])).rowCount).toBe(
      1,
    );
  });
});
