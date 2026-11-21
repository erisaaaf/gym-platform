import type { DatabaseClient } from '@gym/db';

/**
 * TD-029: which accounts must use two-factor sign-in.
 *
 * Phase 2 (now): Super Admins (a row in platform_admins).
 * Added with the tenancy tables: Gym Owner and Gym Admin roles, and front-desk accounts that
 * hold payment permissions. Trainers and members: optional.
 */
export async function requiresTwoFactor(db: DatabaseClient, userId: string): Promise<boolean> {
  const admin = await db.platformAdmin.findUnique({ where: { userId }, select: { userId: true } });
  return admin !== null;
}
