import { describe, expect, it } from 'vitest';
import {
  authorizeGym,
  authorizePlatform,
  canAssignGymRole,
  GYM_PERMISSIONS,
  GYM_ROLE_PERMISSIONS,
  GYM_ROLES,
  gymPermissionsFor,
  gymRolesRequireTwoFactor,
  isScopedPermission,
  PLATFORM_PERMISSIONS,
  PLATFORM_ROLE_PERMISSIONS,
  ROLE_ASSIGNMENT_RULES,
  type GymRole,
  type Principal,
} from '../src';

const GYM_A = '11111111-1111-4111-8111-111111111111';
const GYM_B = '22222222-2222-4222-8222-222222222222';
const inGym = (roles: GymRole[], gymId = GYM_A): Principal => ({
  userId: 'u1',
  platformRoles: [],
  gym: { gymId, roles },
});
const superAdmin: Principal = { userId: 'sa', platformRoles: ['SUPER_ADMIN'] };
const nobody: Principal = { userId: 'n', platformRoles: [] };

describe('catalog integrity', () => {
  it('every role bundle only contains catalogued permissions', () => {
    for (const role of GYM_ROLES) {
      for (const p of GYM_ROLE_PERMISSIONS[role]) expect(GYM_PERMISSIONS).toContain(p);
    }
    for (const p of PLATFORM_ROLE_PERMISSIONS.SUPER_ADMIN)
      expect(PLATFORM_PERMISSIONS).toContain(p);
  });

  it('platform and gym permission namespaces do not overlap', () => {
    const gym = new Set<string>(GYM_PERMISSIONS);
    for (const p of PLATFORM_PERMISSIONS) expect(gym.has(p)).toBe(false);
  });

  it('role maps are frozen (no runtime escalation by mutation)', () => {
    expect(Object.isFrozen(GYM_ROLE_PERMISSIONS)).toBe(true);
    expect(Object.isFrozen(GYM_ROLE_PERMISSIONS.MEMBER)).toBe(true);
    expect(() => (GYM_ROLE_PERMISSIONS.MEMBER as string[]).push('payments.reverse')).toThrow();
    expect(Object.isFrozen(ROLE_ASSIGNMENT_RULES.ADMIN)).toBe(true);
  });

  it('the role → permission map equals the hand-written, reviewed specification', () => {
    // L5: written out by hand from ARCHITECTURE.md §7 (not a generated snapshot, so
    // `vitest -u` cannot silently accept a change). Changing a role's permissions requires
    // editing this list in the same pull request, where it is reviewed.
    const sorted = (values: readonly string[]) => [...values].sort();
    expect(sorted(GYM_ROLE_PERMISSIONS.OWNER)).toEqual(
      sorted([
        'gym.settings.manage',
        'gym.branding.manage',
        'gym.billing.manage',
        'staff.manage',
        'memberships.read',
        'memberships.read.self',
        'members.read',
        'members.create',
        'members.update',
        'membership_plans.manage',
        'memberships.sell',
        'memberships.renew',
        'memberships.freeze',
        'payments.record',
        'payments.reverse',
        'finance.reports.read',
        'expenses.manage',
        'checkins.record',
        'classes.manage',
        'bookings.manage',
        'workout_plans.manage',
        'audit_log.read',
      ]),
    );
    expect(sorted(GYM_ROLE_PERMISSIONS.ADMIN)).toEqual(
      sorted([
        'gym.settings.manage',
        'gym.branding.manage',
        'staff.manage',
        'memberships.read',
        'memberships.read.self',
        'members.read',
        'members.create',
        'members.update',
        'membership_plans.manage',
        'memberships.sell',
        'memberships.renew',
        'memberships.freeze',
        'payments.record',
        'checkins.record',
        'classes.manage',
        'bookings.manage',
        'workout_plans.manage',
      ]),
    );
    expect(sorted(GYM_ROLE_PERMISSIONS.RECEPTIONIST)).toEqual(
      sorted([
        'memberships.read.self',
        'members.read',
        'members.create',
        'members.update',
        'memberships.sell',
        'memberships.renew',
        'memberships.freeze',
        'payments.record',
        'checkins.record',
        'bookings.manage',
      ]),
    );
    expect(sorted(GYM_ROLE_PERMISSIONS.TRAINER)).toEqual(
      sorted([
        'memberships.read.self',
        'members.read.assigned',
        'checkins.record.own',
        'classes.manage.own',
        'bookings.manage.own',
        'workout_plans.manage.assigned',
        'member_data.read.shared',
      ]),
    );
    expect(sorted(GYM_ROLE_PERMISSIONS.MEMBER)).toEqual(
      sorted([
        'memberships.read.self',
        'members.read.self',
        'members.update.self',
        'checkins.self',
        'bookings.self',
        'workout_plans.self',
        'member_data.self',
      ]),
    );
    expect(sorted(PLATFORM_ROLE_PERMISSIONS.SUPER_ADMIN)).toEqual(
      sorted([
        'platform.gyms.read',
        'platform.gyms.create',
        'platform.gyms.update',
        'platform.gyms.change_status',
      ]),
    );
  });
});

describe('privacy rules (Rule 6, TD-008)', () => {
  it('Owner, Admin and Receptionist have no access to private member data', () => {
    for (const role of ['OWNER', 'ADMIN', 'RECEPTIONIST'] as const) {
      expect(GYM_ROLE_PERMISSIONS[role].some((p) => p.startsWith('member_data.'))).toBe(false);
    }
  });

  it('a trainer only gets the consent-gated permission, a member only self', () => {
    expect(GYM_ROLE_PERMISSIONS.TRAINER.filter((p) => p.startsWith('member_data.'))).toEqual([
      'member_data.read.shared',
    ]);
    expect(GYM_ROLE_PERMISSIONS.MEMBER.filter((p) => p.startsWith('member_data.'))).toEqual([
      'member_data.self',
    ]);
  });

  it('a Super Admin has no gym permissions, including private data', () => {
    for (const p of GYM_PERMISSIONS) expect(authorizeGym(superAdmin, GYM_A, p).allowed).toBe(false);
  });
});

describe('authorizeGym (deny by default)', () => {
  it('allows a permission the role holds, in the verified gym', () => {
    expect(authorizeGym(inGym(['RECEPTIONIST']), GYM_A, 'payments.record')).toEqual({
      allowed: true,
    });
  });

  it('denies a permission the role does not hold', () => {
    expect(authorizeGym(inGym(['RECEPTIONIST']), GYM_A, 'payments.reverse')).toEqual({
      allowed: false,
      reason: 'MISSING_PERMISSION',
    });
    expect(authorizeGym(inGym(['MEMBER']), GYM_A, 'members.read').allowed).toBe(false);
    expect(authorizeGym(inGym(['TRAINER']), GYM_A, 'members.read').allowed).toBe(false);
  });

  it('denies without a verified gym context', () => {
    expect(authorizeGym(nobody, GYM_A, 'members.read')).toEqual({
      allowed: false,
      reason: 'NO_GYM_CONTEXT',
    });
  });

  it('denies when the context belongs to another gym (cross-tenant)', () => {
    expect(authorizeGym(inGym(['OWNER'], GYM_B), GYM_A, 'members.read')).toEqual({
      allowed: false,
      reason: 'GYM_MISMATCH',
    });
  });

  it('denies unknown, malformed and platform permissions', () => {
    for (const p of [
      'members.delete',
      '',
      'MEMBERS.READ',
      'members.read ',
      'platform.gyms.read',
      '*',
    ]) {
      expect(authorizeGym(inGym(['OWNER']), GYM_A, p)).toEqual({
        allowed: false,
        reason: 'UNKNOWN_PERMISSION',
      });
    }
  });

  it('ignores unknown or forged role strings', () => {
    const forged = {
      userId: 'x',
      platformRoles: [],
      gym: { gymId: GYM_A, roles: ['SUPER_ADMIN', 'ROOT', 'owner'] },
    };
    expect(authorizeGym(forged as unknown as Principal, GYM_A, 'members.read').allowed).toBe(false);
  });

  it('combines multiple roles in one gym (Trainer + Receptionist)', () => {
    const both = inGym(['TRAINER', 'RECEPTIONIST']);
    expect(authorizeGym(both, GYM_A, 'payments.record').allowed).toBe(true);
    expect(authorizeGym(both, GYM_A, 'classes.manage.own').allowed).toBe(true);
    expect(authorizeGym(both, GYM_A, 'payments.reverse').allowed).toBe(false);
  });

  it('a scoped permission never implies the unscoped one', () => {
    expect(authorizeGym(inGym(['TRAINER']), GYM_A, 'members.read.assigned').allowed).toBe(true);
    expect(authorizeGym(inGym(['TRAINER']), GYM_A, 'members.read').allowed).toBe(false);
    expect(authorizeGym(inGym(['MEMBER']), GYM_A, 'bookings.manage').allowed).toBe(false);
  });

  it('undecided (configurable) entries are denied', () => {
    for (const p of [
      'payments.reverse',
      'finance.reports.read',
      'expenses.manage',
      'audit_log.read',
      'gym.billing.manage',
    ] as const) {
      expect(authorizeGym(inGym(['ADMIN']), GYM_A, p).allowed, p).toBe(false);
    }
    expect(authorizeGym(inGym(['RECEPTIONIST']), GYM_A, 'classes.manage').allowed).toBe(false);
  });

  it('an empty role list grants nothing', () => {
    for (const p of GYM_PERMISSIONS) expect(authorizeGym(inGym([]), GYM_A, p).allowed).toBe(false);
  });
});

describe('authorizePlatform', () => {
  it('allows Super Admin platform permissions', () => {
    for (const p of PLATFORM_PERMISSIONS)
      expect(authorizePlatform(superAdmin, p).allowed).toBe(true);
  });

  it('gym roles never grant platform permissions (not even Owner)', () => {
    for (const p of PLATFORM_PERMISSIONS) {
      expect(authorizePlatform(inGym(['OWNER', 'ADMIN']), p)).toEqual({
        allowed: false,
        reason: 'MISSING_PERMISSION',
      });
    }
  });

  it('denies unknown permissions and forged platform roles', () => {
    expect(authorizePlatform(superAdmin, 'platform.everything')).toEqual({
      allowed: false,
      reason: 'UNKNOWN_PERMISSION',
    });
    expect(authorizePlatform(superAdmin, 'members.read').allowed).toBe(false);
    const forged = { userId: 'x', platformRoles: ['ADMIN', 'super_admin'] } as unknown as Principal;
    expect(authorizePlatform(forged, 'platform.gyms.read').allowed).toBe(false);
  });
});

describe('canAssignGymRole (privilege escalation)', () => {
  it('Owner can assign every gym role except OWNER', () => {
    expect(
      ['ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER'].every((r) => canAssignGymRole(['OWNER'], r)),
    ).toBe(true);
    expect(canAssignGymRole(['OWNER'], 'OWNER')).toBe(false);
  });

  it('Admin can assign staff below Admin, but not Owner or Admin', () => {
    expect(['RECEPTIONIST', 'TRAINER', 'MEMBER'].every((r) => canAssignGymRole(['ADMIN'], r))).toBe(
      true,
    );
    expect(canAssignGymRole(['ADMIN'], 'OWNER')).toBe(false);
    expect(canAssignGymRole(['ADMIN'], 'ADMIN')).toBe(false);
  });

  it('Receptionist, Trainer and Member cannot assign any role, including to themselves', () => {
    for (const actor of ['RECEPTIONIST', 'TRAINER', 'MEMBER'] as const) {
      for (const target of GYM_ROLES)
        expect(canAssignGymRole([actor], target), `${actor}->${target}`).toBe(false);
    }
    expect(canAssignGymRole(['TRAINER', 'RECEPTIONIST'], 'ADMIN')).toBe(false);
  });

  it('nobody can grant SUPER_ADMIN or unknown roles through a gym', () => {
    for (const target of ['SUPER_ADMIN', 'ROOT', 'owner', '', null]) {
      expect(canAssignGymRole(['OWNER'], target)).toBe(false);
    }
  });

  it('forged actor roles grant nothing', () => {
    expect(canAssignGymRole(['SUPER_ADMIN', 'ROOT'], 'MEMBER')).toBe(false);
  });

  it('matches an independently written allow/deny table for every actor/target pair', () => {
    // L4: expected outcomes written by hand from ARCHITECTURE.md §7 ("Staff management:
    // Owner ✔, Admin ✔ not owners") and TD-027 (nobody grants Super Admin). Undecided cases
    // (Admin → Admin, anyone → Owner) are denied. Not derived from the implementation.
    const Y = true;
    const N = false;
    const expected: Record<GymRole, Record<GymRole, boolean>> = {
      //          OWNER ADMIN RECEPT TRAINER MEMBER
      OWNER: { OWNER: N, ADMIN: Y, RECEPTIONIST: Y, TRAINER: Y, MEMBER: Y },
      ADMIN: { OWNER: N, ADMIN: N, RECEPTIONIST: Y, TRAINER: Y, MEMBER: Y },
      RECEPTIONIST: { OWNER: N, ADMIN: N, RECEPTIONIST: N, TRAINER: N, MEMBER: N },
      TRAINER: { OWNER: N, ADMIN: N, RECEPTIONIST: N, TRAINER: N, MEMBER: N },
      MEMBER: { OWNER: N, ADMIN: N, RECEPTIONIST: N, TRAINER: N, MEMBER: N },
    };
    for (const actor of GYM_ROLES) {
      for (const target of GYM_ROLES) {
        expect(canAssignGymRole([actor], target), `${actor} -> ${target}`).toBe(
          expected[actor][target],
        );
      }
    }
  });

  it('multi-role actors get no more than their strongest single role allows', () => {
    const cases: [GymRole[], GymRole, boolean][] = [
      [['ADMIN', 'TRAINER'], 'ADMIN', false],
      [['ADMIN', 'RECEPTIONIST'], 'OWNER', false],
      [['RECEPTIONIST', 'TRAINER', 'MEMBER'], 'MEMBER', false],
      [['OWNER', 'MEMBER'], 'ADMIN', true],
      [['ADMIN', 'MEMBER'], 'TRAINER', true],
    ];
    for (const [actor, target, allowed] of cases) {
      expect(canAssignGymRole(actor, target), `${actor.join('+')} -> ${target}`).toBe(allowed);
    }
  });

  it('the subset safeguard blocks an assignment even if the table allowed it', () => {
    // Simulates a mistaken table edit: a hypothetical actor holding only Receptionist
    // permissions must still not be able to hand out Admin permissions.
    expect(gymPermissionsFor(['RECEPTIONIST']).has('staff.manage')).toBe(false);
    expect(canAssignGymRole(['RECEPTIONIST'], 'ADMIN')).toBe(false);
  });
});

describe('two-factor rule for gym roles (TD-029)', () => {
  it('is mandatory for Owner, Admin and anyone with payment permissions', () => {
    expect(gymRolesRequireTwoFactor(['OWNER'])).toBe(true);
    expect(gymRolesRequireTwoFactor(['ADMIN'])).toBe(true);
    // Receptionist holds payments.record ("can process payments").
    expect(gymRolesRequireTwoFactor(['RECEPTIONIST'])).toBe(true);
    expect(gymRolesRequireTwoFactor(['TRAINER', 'RECEPTIONIST'])).toBe(true);
  });

  it('is optional for Trainer and Member', () => {
    expect(gymRolesRequireTwoFactor(['TRAINER'])).toBe(false);
    expect(gymRolesRequireTwoFactor(['MEMBER'])).toBe(false);
    expect(gymRolesRequireTwoFactor(['TRAINER', 'MEMBER'])).toBe(false);
    expect(gymRolesRequireTwoFactor([])).toBe(false);
  });

  it('ignores unknown role strings', () => {
    expect(gymRolesRequireTwoFactor(['owner', 'ROOT'])).toBe(false);
  });
});

describe('memberships.read (approved 2026-11-22)', () => {
  it('is held by Owner and Admin only, and is a broad (unscoped) permission', () => {
    const holders = GYM_ROLES.filter((role) =>
      GYM_ROLE_PERMISSIONS[role].includes('memberships.read'),
    );
    expect(holders).toEqual(['OWNER', 'ADMIN']);
    expect(isScopedPermission('memberships.read')).toBe(false);
  });
});

describe('memberships.read.self (approved 2026-11-24)', () => {
  it('is held by all five gym roles and is a self-scoped permission', () => {
    expect(GYM_ROLES).toEqual(['OWNER', 'ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER']);
    for (const role of GYM_ROLES) {
      expect(GYM_ROLE_PERMISSIONS[role]).toContain('memberships.read.self');
    }
    expect(isScopedPermission('memberships.read.self')).toBe(true);
  });

  it('does not imply the broad memberships.read', () => {
    for (const role of ['RECEPTIONIST', 'TRAINER', 'MEMBER'] as const) {
      expect(GYM_ROLE_PERMISSIONS[role]).not.toContain('memberships.read');
    }
  });
});

describe('scoped permissions (M4)', () => {
  it('classifies exactly the self/assigned/own/shared permissions as scoped', () => {
    const scoped = GYM_PERMISSIONS.filter(isScopedPermission).sort();
    expect(scoped).toEqual(
      [
        'bookings.manage.own',
        'bookings.self',
        'checkins.record.own',
        'checkins.self',
        'classes.manage.own',
        'member_data.read.shared',
        'member_data.self',
        'members.read.assigned',
        'members.read.self',
        'members.update.self',
        'memberships.read.self',
        'workout_plans.manage.assigned',
        'workout_plans.self',
      ].sort(),
    );
  });

  it('Trainer and Member hold only scoped permissions', () => {
    expect(GYM_ROLE_PERMISSIONS.TRAINER.every(isScopedPermission)).toBe(true);
    expect(GYM_ROLE_PERMISSIONS.MEMBER.every(isScopedPermission)).toBe(true);
  });
});
