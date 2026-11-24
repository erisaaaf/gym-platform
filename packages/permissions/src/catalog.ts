/**
 * Permission catalog (TD-009). Code checks permissions, never role names.
 *
 * Source: ARCHITECTURE.md §7 permission matrix. Only entries the matrix marks as plainly
 * allowed (✔) are granted. Entries marked limited/configurable (◐) are granted only when the
 * limit is a clear scope that later checks can enforce (e.g. "self", "assigned", "own
 * classes"), using a separately named permission. Everything else is denied until the
 * product owner decides (see OPEN_QUESTIONS in roles.ts and IMPLEMENTATION_STATUS.md).
 */

export const PLATFORM_ROLES = ['SUPER_ADMIN'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export const GYM_ROLES = ['OWNER', 'ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER'] as const;
export type GymRole = (typeof GYM_ROLES)[number];

/** Platform-level permissions: never grant anything inside a gym. */
export const PLATFORM_PERMISSIONS = [
  'platform.gyms.read',
  'platform.gyms.create',
  'platform.gyms.update',
  'platform.gyms.change_status',
] as const;
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

/**
 * Gym-level permissions. Suffix convention for scoped variants:
 *   `.self`     only the caller's own records
 *   `.assigned` only members assigned to the caller (trainer assignment, Phase 10)
 *   `.own`      only classes the caller leads
 *   `.shared`   only data the owner explicitly shared (DataShareGrant, TD-008)
 * A scoped permission never implies the unscoped one; the scope is enforced by the service
 * that loads the resource.
 */
export const GYM_PERMISSIONS = [
  'gym.settings.manage',
  'gym.branding.manage',
  'gym.billing.manage',
  'staff.manage',
  'memberships.read',
  'memberships.read.self',
  'members.read',
  'members.create',
  'members.update',
  'members.read.assigned',
  'members.read.self',
  'members.update.self',
  'membership_plans.manage',
  'memberships.sell',
  'memberships.renew',
  'memberships.freeze',
  'payments.record',
  'payments.reverse',
  'finance.reports.read',
  'expenses.manage',
  'checkins.record',
  'checkins.record.own',
  'checkins.self',
  'classes.manage',
  'classes.manage.own',
  'bookings.manage',
  'bookings.manage.own',
  'bookings.self',
  'workout_plans.manage',
  'workout_plans.manage.assigned',
  'workout_plans.self',
  'member_data.read.shared',
  'member_data.self',
  'audit_log.read',
] as const;
export type GymPermission = (typeof GYM_PERMISSIONS)[number];

export type Permission = PlatformPermission | GymPermission;

const platformSet: ReadonlySet<string> = new Set(PLATFORM_PERMISSIONS);
const gymSet: ReadonlySet<string> = new Set(GYM_PERMISSIONS);
const gymRoleSet: ReadonlySet<string> = new Set(GYM_ROLES);

export const isPlatformPermission = (value: unknown): value is PlatformPermission =>
  typeof value === 'string' && platformSet.has(value);
export const isGymPermission = (value: unknown): value is GymPermission =>
  typeof value === 'string' && gymSet.has(value);
export const isGymRole = (value: unknown): value is GymRole =>
  typeof value === 'string' && gymRoleSet.has(value);

const SCOPE_SUFFIXES = ['.self', '.assigned', '.own', '.shared'] as const;

/**
 * Scoped ("narrow") permissions only allow access to a SUBSET of records (own, assigned,
 * own classes, explicitly shared). They are never sufficient on their own: the data-access
 * layer must apply the matching filter (security review M4).
 */
export const isScopedPermission = (permission: GymPermission): boolean =>
  SCOPE_SUFFIXES.some((suffix) => permission.endsWith(suffix));
