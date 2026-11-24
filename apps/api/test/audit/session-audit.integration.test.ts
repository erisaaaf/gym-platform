/**
 * Session-revocation audit events through the REAL HTTP pipeline (Phase 2 Step 2): real sign-in,
 * real sessions, real audit_record and RLS. Audit rows are read only via the admin test connection
 * and are never deleted; each test asserts on its own request IDs and fresh users.
 */
import { createPrismaClient } from '@gym/db/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app';
import {
  adminDb,
  createUser,
  db,
  fixturesDb,
  makeAuthApp,
  mobileHeaders,
  post,
  resetAuthTables,
  signIn,
  webHeaders,
} from '../auth/helpers';

const adminUrl = process.env.ADMIN_DATABASE_URL;
const inspector = adminUrl ? createPrismaClient({ connectionString: adminUrl }) : undefined;

type AuditRow = {
  scope: string;
  gym_id: string | null;
  actor_type: string;
  actor_user_id: string;
  actor_membership_id: string | null;
  action: string;
  target_type: string;
  target_id: string;
  request_id: string;
  metadata: Record<string, unknown>;
};

const eventsFor = (requestId: string) =>
  inspector!.$queryRaw<AuditRow[]>`SELECT * FROM audit_log WHERE request_id = ${requestId}::uuid`;
const eventsByActor = (userId: string) =>
  inspector!.$queryRaw<AuditRow[]>`SELECT * FROM audit_log WHERE actor_user_id = ${userId}::uuid`;

let app: App;
beforeAll(() => {
  if (!db || !adminDb || !inspector) {
    throw new Error(
      'Audit API tests need TEST_APP_DATABASE_URL, TEST_DATABASE_URL and ADMIN_DATABASE_URL',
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

const sessionIdsOf = async (userId: string) =>
  (
    await db!.session.findMany({
      where: { userId },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    })
  ).map((s) => s.id);

describe('POST /v1/auth/sessions/revoke', () => {
  it('revoking an own session returns the unchanged response and writes exactly one event', async () => {
    const user = await createUser();
    const current = await signIn(app, user.email);
    await signIn(app, user.email);
    const [currentId, otherId] = await sessionIdsOf(user.id);
    const res = await post(app, '/v1/auth/sessions/revoke', webHeaders(current.token), {
      sessionId: otherId,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revoked: true });
    const events = await eventsFor(String(res.headers['x-request-id']));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      scope: 'ACCOUNT',
      gym_id: null,
      actor_type: 'USER',
      actor_user_id: user.id,
      actor_membership_id: null,
      action: 'SESSION_REVOKED',
      target_type: 'session',
      target_id: otherId,
      metadata: { current: false },
    });
    expect(currentId).not.toBe(otherId);
  });

  it('revoking the current session records current: true (mobile bearer path too)', async () => {
    const user = await createUser();
    const s = await signIn(app, user.email);
    const [sessionId] = await sessionIdsOf(user.id);
    const res = await post(app, '/v1/auth/sessions/revoke', mobileHeaders(s.token), { sessionId });
    expect(res.json()).toEqual({ revoked: true });
    expect((await eventsFor(String(res.headers['x-request-id'])))[0]!.metadata).toEqual({
      current: true,
    });
  });

  it("another user's or an unknown session: { revoked: false } and NO event", async () => {
    const victim = await createUser();
    const attacker = await createUser();
    await signIn(app, victim.email);
    const a = await signIn(app, attacker.email);
    const [victimSession] = await sessionIdsOf(victim.id);
    for (const sessionId of [victimSession, crypto.randomUUID()]) {
      const res = await post(app, '/v1/auth/sessions/revoke', webHeaders(a.token), { sessionId });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ revoked: false });
      expect(await eventsFor(String(res.headers['x-request-id']))).toEqual([]);
    }
    expect(await sessionIdsOf(victim.id)).toEqual([victimSession]);
  });

  it('keeps the existing validation and authentication contract (400, 401) without events', async () => {
    const user = await createUser();
    const s = await signIn(app, user.email);
    const bad = await post(app, '/v1/auth/sessions/revoke', webHeaders(s.token), {
      sessionId: 'nope',
    });
    expect(bad.statusCode).toBe(400);
    const anon = await post(
      app,
      '/v1/auth/sessions/revoke',
      {},
      { sessionId: crypto.randomUUID() },
    );
    expect(anon.statusCode).toBe(401);
    expect(await eventsByActor(user.id)).toEqual([]);
  });
});

describe('POST /v1/auth/sessions/revoke-others', () => {
  it('records the server-computed count of deleted sessions', async () => {
    const user = await createUser();
    const current = await signIn(app, user.email);
    await signIn(app, user.email);
    await signIn(app, user.email);
    const res = await post(app, '/v1/auth/sessions/revoke-others', webHeaders(current.token));
    expect(res.json()).toEqual({ revoked: 2 });
    const [event] = await eventsFor(String(res.headers['x-request-id']));
    const [kept] = await sessionIdsOf(user.id);
    expect(event).toMatchObject({
      scope: 'ACCOUNT',
      actor_user_id: user.id,
      action: 'OTHER_SESSIONS_REVOKED',
      target_type: 'session',
      target_id: kept,
      metadata: { count: 2 },
    });
  });

  it('records an event with count 0 when there was nothing to revoke', async () => {
    const user = await createUser();
    const s = await signIn(app, user.email);
    const res = await post(app, '/v1/auth/sessions/revoke-others', webHeaders(s.token));
    expect(res.json()).toEqual({ revoked: 0 });
    const events = await eventsFor(String(res.headers['x-request-id']));
    expect(events.map((e) => e.metadata)).toEqual([{ count: 0 }]);
  });
});

describe('audit content', () => {
  it('never contains tokens, hashes, emails, passwords, IPs or user agents', async () => {
    const user = await createUser();
    const current = await signIn(app, user.email);
    await signIn(app, user.email);
    const [, otherId] = await sessionIdsOf(user.id);
    await post(app, '/v1/auth/sessions/revoke', webHeaders(current.token), { sessionId: otherId });
    await post(app, '/v1/auth/sessions/revoke-others', webHeaders(current.token));
    const rows = await eventsByActor(user.id);
    expect(rows).toHaveLength(2);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(user.email);
    expect(text).not.toContain(current.token.split('.')[0]);
    expect(text).not.toMatch(
      /sha256:|password|token|secret|"ip|userAgent|user_agent|\d+\.\d+\.\d+\.\d+/i,
    );
  });
});
