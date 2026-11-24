/**
 * Scoped data access (M4): access objects, precedence and repository filters.
 * Unit and type tests only: the database client is a fake that records the queries.
 */
import type { DatabaseClient } from '@gym/db';
import type { GymRole } from '@gym/permissions';
import type { FastifyRequest } from 'fastify';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  AccessObjectError,
  accessFor,
  assertIssued,
  createGymAccessGuards,
  GymAccessConfigError,
  type GymAccess,
  type GymAccessOptions,
  type PermissionFor,
  type SelfScope,
} from '../../src/data-access/access';
import { createMembershipRepository } from '../../src/data-access/memberships.repository';
import { ForbiddenError } from '../../src/lib/errors';

const GYM = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

function setup(roles: readonly GymRole[], userId = USER, gymId = GYM) {
  const requireGymAccess = createGymAccessGuards(
    async () => ({ userId, gymId, roles }),
    (guard) => guard,
  );
  return requireGymAccess;
}

const fakeRequest = () => ({}) as FastifyRequest;

async function issue<P extends PermissionFor<'memberships'>>(
  roles: readonly GymRole[],
  options: GymAccessOptions<'memberships', P>,
) {
  const guard = setup(roles)(options);
  const request = fakeRequest();
  await guard(request);
  return { access: accessFor(request, guard), guard, request };
}

describe('permission → scope resolution', () => {
  it('a self-only route issues a self scope, even for an Owner who holds memberships.read', async () => {
    const { access } = await issue(['OWNER'], {
      resource: 'memberships',
      allow: ['memberships.read.self'],
    });
    expect(access.scope).toEqual({ kind: 'self', userId: USER });
    expect(access.gymId).toBe(GYM);
    expect(access.actorUserId).toBe(USER);
  });

  it('a broad route issues an all scope for Owner and Admin', async () => {
    for (const role of ['OWNER', 'ADMIN'] as const) {
      const { access } = await issue([role], {
        resource: 'memberships',
        allow: ['memberships.read'],
      });
      expect(access.scope).toEqual({ kind: 'all' });
    }
  });

  it('a broad route refuses roles without memberships.read (no fallback to self)', async () => {
    for (const role of ['RECEPTIONIST', 'TRAINER', 'MEMBER'] as const) {
      const guard = setup([role])({ resource: 'memberships', allow: ['memberships.read'] });
      await expect(guard(fakeRequest())).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it('every gym role gets the self route', async () => {
    for (const role of ['OWNER', 'ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER'] as const) {
      const { access } = await issue([role], {
        resource: 'memberships',
        allow: ['memberships.read.self'],
      });
      expect(access.scope.kind).toBe('self');
    }
  });

  it('with both allowed, the broadest held permission wins, whatever the listed order', async () => {
    const both = ['memberships.read.self', 'memberships.read'] as const;
    const owner = await issue(['OWNER'], { resource: 'memberships', allow: [...both] });
    expect(owner.access.scope.kind).toBe('all');
    const member = await issue(['MEMBER'], { resource: 'memberships', allow: [...both] });
    expect(member.access.scope).toEqual({ kind: 'self', userId: USER });
  });

  it('no roles → 403', async () => {
    const guard = setup([])({ resource: 'memberships', allow: ['memberships.read.self'] });
    await expect(guard(fakeRequest())).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('a failing member check stops the request before any access object exists', async () => {
    const requireGymAccess = createGymAccessGuards(
      async () => {
        throw new ForbiddenError();
      },
      (guard) => guard,
    );
    const guard = requireGymAccess({ resource: 'memberships', allow: ['memberships.read.self'] });
    const request = fakeRequest();
    await expect(guard(request)).rejects.toBeInstanceOf(ForbiddenError);
    expect(() => accessFor(request, guard)).toThrow(AccessObjectError);
  });
});

describe('startup configuration errors', () => {
  const requireGymAccess = setup(['OWNER']);
  it.each([
    ['empty allow', { resource: 'memberships', allow: [] }],
    ['unknown resource', { resource: 'members', allow: ['members.read'] }],
    ['permission without a mapping', { resource: 'memberships', allow: ['members.read.self'] }],
    ['unknown permission', { resource: 'memberships', allow: ['memberships.write'] }],
    ['duplicate', { resource: 'memberships', allow: ['memberships.read', 'memberships.read'] }],
  ])('%s', (_name, options) => {
    expect(() => requireGymAccess(options as never)).toThrow(GymAccessConfigError);
  });
});

describe('access objects cannot be forged or changed', () => {
  it('an object literal is rejected at runtime (and at compile time)', () => {
    const forged = {
      resource: 'memberships',
      gymId: GYM,
      actorUserId: USER,
      scope: { kind: 'all' },
    };
    expect(() => assertIssued(forged, 'memberships')).toThrow(AccessObjectError);
    const repo = createMembershipRepository(fakeDb().db);
    // @ts-expect-error: a plain object is not a GymAccess (private fields)
    void repo.list(forged).catch(() => undefined);
  });

  it('a cast object is rejected by every repository method', async () => {
    const { db, calls } = fakeDb();
    const repo = createMembershipRepository(db);
    const forged = { scope: { kind: 'all' }, gymId: GYM } as unknown as GymAccess<'memberships'>;
    await expect(repo.list(forged)).rejects.toBeInstanceOf(AccessObjectError);
    await expect(repo.findById(forged, USER)).rejects.toBeInstanceOf(AccessObjectError);
    await expect(
      repo.findSelf(forged as unknown as GymAccess<'memberships', SelfScope>),
    ).rejects.toBeInstanceOf(AccessObjectError);
    expect(calls).toEqual([]); // no query was made
  });

  it('a copy made from the real prototype is rejected', async () => {
    const { access } = await issue(['OWNER'], {
      resource: 'memberships',
      allow: ['memberships.read'],
    });
    const copy = Object.create(Object.getPrototypeOf(access) as object) as unknown;
    expect(() => assertIssued(copy, 'memberships')).toThrow(AccessObjectError);
  });

  it('the constructor cannot be called from outside the module', async () => {
    const { access } = await issue(['OWNER'], {
      resource: 'memberships',
      allow: ['memberships.read'],
    });
    const Ctor = access.constructor as new (...args: unknown[]) => unknown;
    expect(
      () => new Ctor(Symbol('gym-access.issue'), 'memberships', GYM, USER, { kind: 'all' }),
    ).toThrow(AccessObjectError);
  });

  it('issued objects and their scopes are frozen', async () => {
    const { access } = await issue(['MEMBER'], {
      resource: 'memberships',
      allow: ['memberships.read.self'],
    });
    expect(Object.isFrozen(access)).toBe(true);
    expect(Object.isFrozen(access.scope)).toBe(true);
    expect(() => {
      (access.scope as { userId: string }).userId = 'someone-else';
    }).toThrow(TypeError);
    expect(() => {
      (access as unknown as { gymId: string }).gymId = 'other';
    }).toThrow(TypeError);
    expect(access.scope).toEqual({ kind: 'self', userId: USER });
    expect(access.gymId).toBe(GYM);
  });

  it('checks the resource and the scope kind', async () => {
    const { access } = await issue(['OWNER'], {
      resource: 'memberships',
      allow: ['memberships.read'],
    });
    expect(() => assertIssued(access, 'members' as never)).toThrow(AccessObjectError);
    expect(() => assertIssued(access, 'memberships', ['self'])).toThrow(AccessObjectError);
    expect(() => assertIssued(access, 'memberships', ['all'])).not.toThrow();
  });

  it('accessFor fails closed when the guard did not run or a different guard ran', async () => {
    const requireGymAccess = setup(['OWNER']);
    const a = requireGymAccess({ resource: 'memberships', allow: ['memberships.read'] });
    const b = requireGymAccess({ resource: 'memberships', allow: ['memberships.read'] });
    const request = fakeRequest();
    expect(() => accessFor(request, a)).toThrow(AccessObjectError);
    await b(request);
    expect(() => accessFor(request, a)).toThrow(AccessObjectError);
    expect(accessFor(request, b).scope.kind).toBe('all');
  });
});

describe('types', () => {
  it('a self-only guard yields a self-scoped access type; a broad one does not fit findSelf', async () => {
    const requireGymAccess = setup(['OWNER']);
    const self = requireGymAccess({ resource: 'memberships', allow: ['memberships.read.self'] });
    const all = requireGymAccess({ resource: 'memberships', allow: ['memberships.read'] });
    const request = fakeRequest();
    await self(request);
    const selfAccess = accessFor(request, self);
    expectTypeOf(selfAccess.scope).toEqualTypeOf<SelfScope>();
    const repo = createMembershipRepository(fakeDb().db);
    const typeOnly = () => {
      // @ts-expect-error: an all-scope object cannot be passed to findSelf
      void repo.findSelf(accessFor(request, all));
      // @ts-expect-error: repository methods require an access object
      void repo.list();
      // @ts-expect-error: allow must list permissions that exist for the resource
      requireGymAccess({ resource: 'memberships', allow: ['members.read'] });
    };
    void typeOnly;
  });
});

// ---------------------------------------------------------------------------------------------
// Repository filters, with a fake database client
// ---------------------------------------------------------------------------------------------

interface Call {
  op: string;
  args: unknown;
  gym: string;
}

function fakeDb() {
  const calls: Call[] = [];
  const db = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      let gym = '';
      const tx = {
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (strings.join('?').includes('set_config')) gym = String(values[0]);
          return [{ gym_id: gym }];
        },
        gymMembership: {
          findMany: async (args: unknown) => {
            calls.push({ op: 'findMany', args, gym });
            return [];
          },
          findFirst: async (args: unknown) => {
            calls.push({ op: 'findFirst', args, gym });
            return null;
          },
        },
      };
      return fn(tx);
    },
  } as unknown as DatabaseClient;
  return { db, calls };
}

describe('membership repository filters', () => {
  it('self scope: filters on the actor, inside a tenant transaction for the guard-validated gym', async () => {
    const { db, calls } = fakeDb();
    const repo = createMembershipRepository(db);
    const { access } = await issue(['OWNER'], {
      resource: 'memberships',
      allow: ['memberships.read.self'],
    });
    await repo.findSelf(access);
    await repo.list(access);
    await repo.findById(access, '33333333-3333-4333-8333-333333333333');
    expect(calls).toEqual([
      expect.objectContaining({
        op: 'findFirst',
        gym: GYM,
        args: expect.objectContaining({ where: { AND: [{ gymId: GYM, userId: USER }] } }),
      }),
      expect.objectContaining({
        op: 'findMany',
        gym: GYM,
        args: expect.objectContaining({ where: { AND: [{ gymId: GYM, userId: USER }] } }),
      }),
      expect.objectContaining({
        op: 'findFirst',
        gym: GYM,
        args: expect.objectContaining({
          where: {
            AND: [{ gymId: GYM, userId: USER }, { id: '33333333-3333-4333-8333-333333333333' }],
          },
        }),
      }),
    ]);
  });

  it('all scope: no user filter, still the guard-validated gym', async () => {
    const { db, calls } = fakeDb();
    const repo = createMembershipRepository(db);
    const { access } = await issue(['ADMIN'], {
      resource: 'memberships',
      allow: ['memberships.read'],
    });
    await repo.list(access);
    expect(calls).toEqual([
      expect.objectContaining({
        op: 'findMany',
        gym: GYM,
        args: expect.objectContaining({ where: { AND: [{ gymId: GYM }] } }),
      }),
    ]);
  });

  it('findSelf refuses an all-scope object at runtime', async () => {
    const { db, calls } = fakeDb();
    const repo = createMembershipRepository(db);
    const { access } = await issue(['OWNER'], {
      resource: 'memberships',
      allow: ['memberships.read'],
    });
    await expect(
      repo.findSelf(access as unknown as GymAccess<'memberships', SelfScope>),
    ).rejects.toBeInstanceOf(AccessObjectError);
    expect(calls).toEqual([]);
  });

  it('responses never select the user ID', async () => {
    const { db, calls } = fakeDb();
    const repo = createMembershipRepository(db);
    const { access } = await issue(['MEMBER'], {
      resource: 'memberships',
      allow: ['memberships.read.self'],
    });
    await repo.findSelf(access);
    const select = (calls[0]!.args as { select: Record<string, unknown> }).select;
    expect(Object.keys(select).sort()).toEqual(['createdAt', 'id', 'joinedAt', 'roles', 'status']);
  });
});
