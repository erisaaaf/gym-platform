import type { DatabaseClient } from '@gym/db';
import { gymRolesRequireTwoFactor } from '@gym/permissions';
import type { MembershipResolver } from '../authz/membership';

/**
 * TD-029: is two-factor sign-in mandatory for this account?
 *  - Super Admins (a row in platform_admins).
 *  - Gym Owners and Admins, and any account that can process or manage payments, in ANY gym
 *    where the user has an active membership (rule in @gym/permissions).
 * Trainers and members alone: optional.
 *
 * Account-wide on purpose: a privileged account without 2FA is restricted to enrolment and
 * recovery everywhere, not only inside the gym where it holds the privileged role.
 */
export async function requiresTwoFactor(
  db: DatabaseClient,
  memberships: MembershipResolver,
  userId: string,
): Promise<boolean> {
  const admin = await db.platformAdmin.findUnique({ where: { userId }, select: { userId: true } });
  if (admin) return true;
  return gymRolesRequireTwoFactor(await memberships.activeRolesInAnyGym(userId));
}
