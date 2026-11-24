import type { GymPermission, GymRole, PlatformPermission, PlatformRole } from './catalog';

/**
 * Role → permission bundles (TD-009). Frozen: nothing can add permissions at runtime.
 *
 * Deliberately NOT granted (Rule 6, TD-008): Owner and Admin have no access to members'
 * private fitness data (`member_data.*`). Super Admin has no gym permissions at all; gym
 * access for support will be an explicit, audit-logged mechanism (ARCHITECTURE.md §5).
 */
const freeze = <T>(values: readonly T[]): readonly T[] => Object.freeze([...values]);

export const PLATFORM_ROLE_PERMISSIONS: Readonly<
  Record<PlatformRole, readonly PlatformPermission[]>
> = Object.freeze({
  SUPER_ADMIN: freeze<PlatformPermission>([
    'platform.gyms.read',
    'platform.gyms.create',
    'platform.gyms.update',
    'platform.gyms.change_status',
  ]),
});

export const GYM_ROLE_PERMISSIONS: Readonly<Record<GymRole, readonly GymPermission[]>> =
  Object.freeze({
    OWNER: freeze<GymPermission>([
      'gym.settings.manage',
      'gym.branding.manage',
      'gym.billing.manage',
      'staff.manage',
      'memberships.read', // approved 2026-11-22 (read-only membership listing)
      'memberships.read.self', // approved 2026-11-24: own membership in this gym only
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
    ADMIN: freeze<GymPermission>([
      // Settings/branding: matrix says "◐ no billing" → settings and branding yes, billing no.
      'gym.settings.manage',
      'gym.branding.manage',
      // Staff management "✔ (not owners)": the owner restriction is enforced by
      // ROLE_ASSIGNMENT_RULES below.
      'staff.manage',
      'memberships.read', // approved 2026-11-22; Receptionist intentionally excluded
      'memberships.read.self', // approved 2026-11-24: own membership in this gym only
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
      // Not granted pending decisions: payments.reverse, finance.reports.read,
      // expenses.manage ("configurable"), audit_log.read ("◐", scope undefined).
    ]),
    RECEPTIONIST: freeze<GymPermission>([
      'memberships.read.self', // approved 2026-11-24: own membership in this gym only
      'members.read',
      'members.create',
      'members.update',
      'memberships.sell',
      'memberships.renew',
      'memberships.freeze',
      'payments.record',
      'checkins.record',
      'bookings.manage',
      // Not granted pending decision: class schedule "◐" (scope undefined).
    ]),
    TRAINER: freeze<GymPermission>([
      'memberships.read.self', // approved 2026-11-24: own membership in this gym only
      'members.read.assigned',
      'checkins.record.own',
      'classes.manage.own',
      'bookings.manage.own',
      'workout_plans.manage.assigned',
      'member_data.read.shared', // still requires the member's DataShareGrant (TD-008)
    ]),
    MEMBER: freeze<GymPermission>([
      'memberships.read.self', // approved 2026-11-24: own membership in this gym only
      'members.read.self',
      'members.update.self',
      'checkins.self',
      'bookings.self',
      'workout_plans.self',
      'member_data.self',
    ]),
  });

/**
 * Which gym roles an actor may assign or remove (privilege-escalation guard).
 * - Owner: every gym role except OWNER (ownership transfer is an open question).
 * - Admin: "staff management, not owners". Whether an Admin may create other Admins is not
 *   decided, so it is denied.
 * - Everyone else: none. Nobody can grant SUPER_ADMIN through a gym.
 * In addition, `canAssignGymRole` requires every permission of the target role to be
 * "covered" by the actor's own permissions (see `covers` in authorize.ts). Covered means: the
 * actor holds it; or it is a narrower scope (`.assigned` / `.own`) of a permission the actor
 * holds; or it is self-scoped (`.self`, about the holder's own data only); or it is
 * consent-gated (`member_data.read.shared`, useless without the member's grant). It is NOT
 * a strict subset check: e.g. an Owner can assign Trainer without holding
 * `member_data.read.shared`. Whether an Owner/Admin may assign roles to THEMSELVES is an
 * open question (review finding M3); this function does not know who the target user is.
 */
export const ROLE_ASSIGNMENT_RULES: Readonly<Record<GymRole, readonly GymRole[]>> = Object.freeze({
  OWNER: freeze<GymRole>(['ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER']),
  ADMIN: freeze<GymRole>(['RECEPTIONIST', 'TRAINER', 'MEMBER']),
  RECEPTIONIST: freeze<GymRole>([]),
  TRAINER: freeze<GymRole>([]),
  MEMBER: freeze<GymRole>([]),
});

/** Unresolved business rules. Each one is denied until the product owner decides. */
export const OPEN_QUESTIONS = Object.freeze([
  'Admin: may reverse payments? (matrix: configurable)',
  'Admin: may read financial reports and manage expenses? (matrix: configurable)',
  'Admin: which part of the audit log? (matrix: ◐)',
  'Receptionist: what part of the class schedule may they manage? (matrix: ◐)',
  'Receptionist: may they invite/create member accounts for the app? (needs invitations, Phase 3/6)',
  'Admin: may an Admin create or remove other Admins?',
  'Owner: how is gym ownership assigned or transferred (Super Admin only?)',
  'Trainer: does a trainer see a member profile beyond assigned members (e.g. for check-in)?',
  'Super Admin support access to a gym: scope, approval and duration',
]);
