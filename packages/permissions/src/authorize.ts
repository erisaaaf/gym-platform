import {
  isGymPermission,
  isGymRole,
  isPlatformPermission,
  type GymPermission,
  type GymRole,
  type PlatformPermission,
} from './catalog';
import { GYM_ROLE_PERMISSIONS, PLATFORM_ROLE_PERMISSIONS, ROLE_ASSIGNMENT_RULES } from './roles';

/**
 * Who is asking, as established by the SERVER (session + database), never by the client.
 * - `platformRoles`: from `platform_admins`.
 * - `gym`: present only after the server verified an ACTIVE membership in an ACTIVE gym for
 *   the gym ID in the request path (tenant layer, later Phase 2 step).
 */
export interface Principal {
  userId: string;
  platformRoles: readonly 'SUPER_ADMIN'[];
  gym?: GymContext;
}

export interface GymContext {
  gymId: string;
  roles: readonly GymRole[];
}

export type Decision =
  | { allowed: true }
  | {
      allowed: false;
      reason: 'UNKNOWN_PERMISSION' | 'NO_GYM_CONTEXT' | 'GYM_MISMATCH' | 'MISSING_PERMISSION';
    };

const DENY = (reason: Extract<Decision, { allowed: false }>['reason']): Decision => ({
  allowed: false,
  reason,
});
const ALLOW: Decision = Object.freeze({ allowed: true });

/** Union of permissions of the given roles. Unknown role strings contribute nothing. */
export function gymPermissionsFor(roles: readonly unknown[]): ReadonlySet<GymPermission> {
  const result = new Set<GymPermission>();
  for (const role of roles) {
    if (!isGymRole(role)) continue;
    for (const permission of GYM_ROLE_PERMISSIONS[role]) result.add(permission);
  }
  return result;
}

export function platformPermissionsFor(roles: readonly unknown[]): ReadonlySet<PlatformPermission> {
  const result = new Set<PlatformPermission>();
  for (const role of roles) {
    if (role !== 'SUPER_ADMIN') continue;
    for (const permission of PLATFORM_ROLE_PERMISSIONS.SUPER_ADMIN) result.add(permission);
  }
  return result;
}

/** Platform-level check. Gym roles never grant platform permissions. */
export function authorizePlatform(principal: Principal, permission: string): Decision {
  if (!isPlatformPermission(permission)) return DENY('UNKNOWN_PERMISSION');
  return platformPermissionsFor(principal.platformRoles).has(permission)
    ? ALLOW
    : DENY('MISSING_PERMISSION');
}

/**
 * Gym-level check for one specific gym. Deny by default:
 * unknown permission, no verified gym context, a context for a different gym, or a missing
 * permission are all denials. Platform roles never grant gym permissions.
 */
export function authorizeGym(principal: Principal, gymId: string, permission: string): Decision {
  if (!isGymPermission(permission)) return DENY('UNKNOWN_PERMISSION');
  if (!principal.gym) return DENY('NO_GYM_CONTEXT');
  if (principal.gym.gymId !== gymId) return DENY('GYM_MISMATCH');
  return gymPermissionsFor(principal.gym.roles).has(permission)
    ? ALLOW
    : DENY('MISSING_PERMISSION');
}

/** Permissions that only concern the holder's own data, never power over other people. */
const isSelfScoped = (permission: GymPermission) => permission.endsWith('.self');
/** Consent-gated: useless without the data owner's explicit grant (TD-008). */
const CONSENT_GATED: ReadonlySet<GymPermission> = new Set<GymPermission>([
  'member_data.read.shared',
]);

/**
 * Does holding `held` mean granting `target` to someone else is not an escalation?
 * Yes if: the actor holds `target` itself; `target` is a narrower scope of a permission the
 * actor holds (`members.read.assigned` under `members.read`); `target` is self-scoped; or it
 * is consent-gated. Note: Owners/Admins can therefore assign the Trainer role without
 * themselves gaining any access to private member data.
 */
function covers(held: ReadonlySet<GymPermission>, target: GymPermission): boolean {
  if (held.has(target) || isSelfScoped(target) || CONSENT_GATED.has(target)) return true;
  const parent = target.slice(0, target.lastIndexOf('.'));
  return /\.(assigned|own)$/.test(target) && isGymPermission(parent) && held.has(parent);
}

/**
 * May the actor assign (or remove) `targetRole` in their gym? Requires BOTH:
 *  1. the explicit assignment table allows it for one of the actor's roles, and
 *  2. every permission of the target role is covered by the actor's own (see `covers`).
 */
export function canAssignGymRole(actorRoles: readonly unknown[], targetRole: unknown): boolean {
  if (!isGymRole(targetRole)) return false;
  const actorGymRoles = actorRoles.filter(isGymRole);
  const allowedByTable = actorGymRoles.some((role) =>
    ROLE_ASSIGNMENT_RULES[role].includes(targetRole),
  );
  if (!allowedByTable) return false;
  const actorPermissions = gymPermissionsFor(actorGymRoles);
  return GYM_ROLE_PERMISSIONS[targetRole].every((permission) =>
    covers(actorPermissions, permission),
  );
}

/** Gym roles that always require two-factor sign-in (TD-029). */
const TWO_FACTOR_ROLES: ReadonlySet<GymRole> = new Set<GymRole>(['OWNER', 'ADMIN']);
/** Holding any of these makes two-factor mandatory, whatever the role name (TD-029). */
const PAYMENT_PERMISSIONS: readonly GymPermission[] = ['payments.record', 'payments.reverse'];

/**
 * TD-029 (approved 2026-11-21): two-factor is mandatory for Owner and Admin, and for any
 * account that can process or manage payments (today: Receptionist, via `payments.record`).
 * Trainer and Member alone: optional. Unknown role strings are ignored.
 */
export function gymRolesRequireTwoFactor(roles: readonly unknown[]): boolean {
  const known = roles.filter(isGymRole);
  if (known.some((role) => TWO_FACTOR_ROLES.has(role))) return true;
  const permissions = gymPermissionsFor(known);
  return PAYMENT_PERMISSIONS.some((permission) => permissions.has(permission));
}
