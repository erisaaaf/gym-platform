/**
 * Concurrency tests for the audited session-revocation endpoints (security review M-A-2).
 *
 * Deterministic coordination, no timing assumptions:
 *  - an EXTERNAL transaction (migrator connection, its own pool) takes a row lock on a session;
 *  - the API requests run on the API's own pool and block on that lock;
 *  - the test waits until PostgreSQL reports the expected number of backends waiting on a lock
 *    (pg_stat_activity via the admin connection), then performs the next step.
 * The poll checks a database condition; it does not assume how long anything takes.
 *
 * Audit rows are never deleted; assertions use this test's own users and session IDs.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createPrismaClient } from '@gym/db/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app';
import { hashSessionToken } from '../../src/modules/auth/hashed-session-adapter';
import {
  adminDb,
  createUser,
  db,
  fixturesDb,
  makeAuthApp,
  post,
  resetAuthTables,
  signIn,
  webHeaders,
} from '../auth/helpers';

const adminUrl = process.env.ADMIN_DATABASE_URL;
const inspector = adminUrl ? createPrismaClient({ connectionString: adminUrl }) : undefined;

let app: App;
beforeAll(() => {
  if (!db || !adminDb || !inspector) {
    throw new Error(
      'Concurrency tests need TEST_APP_DATABASE_URL, TEST_DATABASE_URL and ADMIN_DATABASE_URL',
    );
  }
});
beforeEach(async () => {
  await resetAuthTables();
  app = await makeAuthApp();
});
afterEach(async () => app.close());
afterAll(async () => {
  await resetAuthTables();
  await Promise.all([
    db?.$disconnect(),
    adminDb?.$disconnect(),
    fixturesDb?.$disconnect(),
    inspector?.$disconnect(),
  ]);
});

/** Holds `SELECT … FOR UPDATE` on a session in its own transaction until release() is called. */
async function holdSessionLock(sessionId: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const done = adminDb!.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${sessionId}::uuid FOR UPDATE`;
      locked();
      await released;
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
  await isLocked;
  return { release, done };
}

/** Waits until exactly `expected` gym_app backends are blocked on a lock touching `sessions`. */
async function waitForLockWaiters(expected: number) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [row] = await inspector!.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND usename = 'gym_app'
        AND wait_event_type = 'Lock' AND query ILIKE '%sessions%'`;
    if (row!.n === expected) return;
    if (row!.n > expected) throw new Error(`unexpected lock waiters: ${row!.n}`);
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${expected} lock waiter(s)`);
    await new Promise((resolve) => setImmediate(resolve)); // yield, then re-check the condition
  }
}

const sessionIdsOf = async (userId: string) =>
  (
    await db!.session.findMany({
      where: { userId },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    })
  ).map((s) => s.id);

describe('Test A: two simultaneous revokes of the same session', () => {
  it('exactly one succeeds with one event; the other waits for the lock and returns false', async () => {
    const user = await createUser();
    const current = await signIn(app, user.email);
    await signIn(app, user.email);
    const [, target] = await sessionIdsOf(user.id);

    const lock = await holdSessionLock(target!);
    const first = post(app, '/v1/auth/sessions/revoke', webHeaders(current.token), {
      sessionId: target,
    });
    const second = post(app, '/v1/auth/sessions/revoke', webHeaders(current.token), {
      sessionId: target,
    });
    await waitForLockWaiters(2); // both requests are blocked on the same row lock
    lock.release();
    await lock.done;

    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]); // no 500
    expect(results.map((r) => r.json().revoked).sort()).toEqual([false, true]);

    const events = await inspector!.$queryRaw<{ request_id: string; metadata: unknown }[]>`
      SELECT request_id, metadata FROM audit_log
      WHERE action = 'SESSION_REVOKED' AND target_id = ${target}::uuid`;
    expect(events).toHaveLength(1); // no duplicate event
    const winner = results.find((r) => r.json().revoked === true)!;
    expect(events[0]!.request_id).toBe(String(winner.headers['x-request-id']));
    expect(await sessionIdsOf(user.id)).not.toContain(target);
  });
});

describe('Test B: a session created while revoke-others is running', () => {
  it('does not fail; the event count equals the rows this operation deleted', async () => {
    const user = await createUser();
    const current = await signIn(app, user.email);
    await signIn(app, user.email);
    await signIn(app, user.email);
    const [currentId, lockedOther] = await sessionIdsOf(user.id);
    expect(await sessionIdsOf(user.id)).toHaveLength(3);

    // Block revoke-others' DELETE on one of the two other sessions.
    const lock = await holdSessionLock(lockedOther!);
    const revoke = post(app, '/v1/auth/sessions/revoke-others', webHeaders(current.token));
    await waitForLockWaiters(1);

    // While the DELETE is waiting: a new session for the same user is created and committed.
    const lateSessionId = randomUUID();
    await db!.session.create({
      data: {
        id: lateSessionId,
        userId: user.id,
        token: hashSessionToken(randomBytes(24).toString('base64url')),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });

    lock.release();
    await lock.done;
    const res = await revoke;

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revoked: 2 }); // the two sessions that existed when it started
    const [event] = await inspector!.$queryRaw<
      { metadata: { count: number }; target_id: string }[]
    >`
      SELECT metadata, target_id FROM audit_log WHERE request_id = ${String(res.headers['x-request-id'])}::uuid`;
    expect(event!.metadata).toEqual({ count: 2 });
    expect(event!.target_id).toBe(currentId);
    // The count describes the rows THIS operation deleted, not every session after commit:
    expect((await sessionIdsOf(user.id)).sort()).toEqual([currentId, lateSessionId].sort());
  });
});
