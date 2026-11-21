import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedFirstSuperAdmin } from '../../src/modules/auth/seed-super-admin';
import {
  adminDb,
  db,
  hasher,
  hasTestDatabase,
  makeAuthApp,
  resetAuthTables,
  signIn,
  webHeaders,
} from './helpers';

describe.skipIf(!hasTestDatabase)('first Super Admin seed (TD-027)', () => {
  beforeEach(resetAuthTables);
  afterAll(async () => {
    await db?.$disconnect();
    await adminDb?.$disconnect();
  });

  const input = {
    email: 'Owner@Gym.test',
    name: 'Platform Owner',
    password: 'correct horse battery staple',
  };

  it('creates exactly one Super Admin, who must enrol 2FA before doing anything else', async () => {
    const result = await seedFirstSuperAdmin(adminDb!, hasher, input);
    expect(result.created).toBe(true);
    expect(await adminDb!.platformAdmin.count()).toBe(1);

    const app = await makeAuthApp();
    try {
      const session = await signIn(app, 'owner@gym.test', {
        surface: 'platform',
        password: input.password,
      });
      expect(session.status).toBe(200);
      const res = await app.inject({
        method: 'GET',
        url: '/v1/platform/auth/list-sessions',
        headers: webHeaders(session.token, 'platform'),
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('does nothing when a Super Admin already exists (including concurrent runs)', async () => {
    const results = await Promise.all([
      seedFirstSuperAdmin(adminDb!, hasher, input),
      seedFirstSuperAdmin(adminDb!, hasher, { ...input, email: 'second@gym.test' }),
    ]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await adminDb!.platformAdmin.count()).toBe(1);
  });

  it('rejects weak input without echoing the password', async () => {
    await expect(
      seedFirstSuperAdmin(adminDb!, hasher, { ...input, password: 'short' }),
    ).rejects.toThrow(/password/);
    await expect(
      seedFirstSuperAdmin(adminDb!, hasher, { ...input, password: 'short' }),
    ).rejects.not.toThrow(/short/);
  });

  it('the API runtime role cannot create Super Admins', async () => {
    const user = await db!.user.create({
      data: { id: crypto.randomUUID(), email: 'x@gym.test', name: 'X' },
    });
    await expect(db!.platformAdmin.create({ data: { userId: user.id } })).rejects.toThrow(
      /permission denied/i,
    );
  });
});
