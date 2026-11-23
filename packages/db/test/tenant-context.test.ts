/**
 * Direct tests for withTenantContext (security review M-S1-3). Real PostgreSQL, real Prisma
 * interactive transactions, connected as the RUNTIME role (gym_app).
 *
 * Determinism: the pool tests use a Prisma client whose pg pool has exactly ONE connection and
 * assert the same backend PID inside and after the transaction, so "the next query on the same
 * connection" is guaranteed rather than assumed.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TenantContextError, withTenantContext, type DatabaseClient } from '../src';
import { PrismaClient } from '../src/generated/prisma/client';
import {
  connect,
  createGym,
  createMembership,
  createUser,
  requireEnv,
  resetTenancy,
} from './helpers';

let singleConnection: DatabaseClient;
let migrator: pg.Client;
let fixtures: pg.Client;

beforeAll(async () => {
  singleConnection = new PrismaClient({
    adapter: new PrismaPg({ connectionString: requireEnv('TEST_APP_DATABASE_URL'), max: 1 }),
  }) as unknown as DatabaseClient;
  [migrator, fixtures] = await Promise.all([
    connect('TEST_DATABASE_URL'),
    connect('TEST_FIXTURES_DATABASE_URL'),
  ]);
});
afterAll(async () => {
  await resetTenancy(migrator, fixtures);
  await singleConnection?.$disconnect();
  await Promise.all([migrator?.end(), fixtures?.end()]);
});
beforeEach(async () => resetTenancy(migrator, fixtures));

const backendPid = async (db: { $queryRaw: DatabaseClient['$queryRaw'] }) =>
  (await db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
const currentSetting = async (db: { $queryRaw: DatabaseClient['$queryRaw'] }) =>
  (
    await db.$queryRaw<{ v: string | null }[]>`
      SELECT current_setting('app.current_gym_id', true) AS v`
  )[0]!.v;

/** Wraps the real client to count $transaction calls (no behaviour is replaced). */
function countingTransactions(db: DatabaseClient) {
  const counter = { calls: 0 };
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (...args: unknown[]) => {
          counter.calls += 1;
          return (target.$transaction as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { db: proxy, counter };
}

describe('withTenantContext', () => {
  it('rejects an invalid gym ID with TenantContextError before touching the database', async () => {
    const { db, counter } = countingTransactions(singleConnection);
    for (const bad of ['', 'not-a-uuid', "x' OR '1'='1", '00000000-0000-0000-0000-000000000000']) {
      await expect(
        withTenantContext(db, bad, async () => 'ran'),
        bad,
      ).rejects.toBeInstanceOf(TenantContextError);
    }
    expect(counter.calls).toBe(0);
  });

  it('sets the context inside the transaction and RLS returns only that gym', async () => {
    const [gymA, gymB] = [await createGym(fixtures), await createGym(fixtures)];
    await createMembership(fixtures, gymA, await createUser(migrator), ['OWNER']);
    await createMembership(fixtures, gymB, await createUser(migrator), ['OWNER']);
    const seen = await withTenantContext(singleConnection, gymA.toUpperCase(), async (tx) => ({
      setting: await currentSetting(tx),
      gyms: await tx.gym.findMany({ select: { id: true } }),
      memberships: await tx.gymMembership.findMany({ select: { gymId: true } }),
    }));
    expect(seen.setting).toBe(gymA); // normalised to lower case
    expect(seen.gyms).toEqual([{ id: gymA }]);
    expect(seen.memberships).toEqual([{ gymId: gymA }]);
  });

  it('fails safely when the read-back does not match (and runs no callback)', async () => {
    // Only the read-back query result is replaced, to simulate a mismatch; the transaction,
    // set_config and rollback are real.
    let ran = false;
    const tampered = new Proxy(singleConnection, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => Promise<unknown>) =>
          target.$transaction(async (tx) => {
            let calls = 0;
            const txProxy = new Proxy(tx, {
              get(t, p, r) {
                if (p !== '$queryRaw') return Reflect.get(t, p, r);
                return (...args: Parameters<typeof t.$queryRaw>) => {
                  calls += 1;
                  return calls === 2
                    ? Promise.resolve([{ gym_id: '11111111-1111-4111-8111-111111111111' }])
                    : t.$queryRaw(...args);
                };
              },
            });
            return fn(txProxy);
          });
      },
    });
    const gym = await createGym(fixtures);
    await expect(
      withTenantContext(tampered, gym, async () => {
        ran = true;
      }),
    ).rejects.toThrow(/tenant context could not be established/);
    expect(ran).toBe(false);
    expect(await currentSetting(singleConnection)).toBeFalsy(); // rolled back, nothing leaked
  });

  it('after the helper, the SAME pooled connection has no tenant context and sees no rows', async () => {
    const gym = await createGym(fixtures);
    await createMembership(fixtures, gym, await createUser(migrator), ['OWNER']);
    const insidePid = await withTenantContext(singleConnection, gym, async (tx) => {
      expect(await tx.gym.count()).toBe(1);
      return backendPid(tx);
    });
    expect(await backendPid(singleConnection)).toBe(insidePid); // same physical connection
    expect(await currentSetting(singleConnection)).toBeFalsy();
    expect(await singleConnection.gym.count()).toBe(0);
    expect(await singleConnection.gymMembership.count()).toBe(0);
  });

  it('an error inside the callback rolls back its writes and leaks no context', async () => {
    const gym = await createGym(fixtures);
    const userId = crypto.randomUUID();
    let insidePid = 0;
    await expect(
      withTenantContext(singleConnection, gym, async (tx) => {
        insidePid = await backendPid(tx);
        // gym_app may write the (non-tenant) users table; this write must be rolled back.
        await tx.user.create({
          data: { id: userId, name: 'Rollback', email: `${userId}@gym.test` },
        });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await backendPid(singleConnection)).toBe(insidePid);
    expect(await currentSetting(singleConnection)).toBeFalsy();
    expect(await singleConnection.user.count({ where: { id: userId } })).toBe(0);
  });

  it('never creates a session-level setting: after many calls the connection default stays empty', async () => {
    const [gymA, gymB] = [await createGym(fixtures), await createGym(fixtures)];
    for (const gym of [gymA, gymB, gymA]) {
      await withTenantContext(singleConnection, gym, async (tx) => currentSetting(tx));
    }
    const rows = await singleConnection.$queryRaw<{ reset_val: string | null }[]>`
      SELECT reset_val FROM pg_settings WHERE name = 'app.current_gym_id'`;
    // A custom setting set only with is_local = true never becomes a session value.
    expect(rows.length === 0 || !rows[0]!.reset_val).toBe(true);
    expect(await currentSetting(singleConnection)).toBeFalsy();
  });
});
