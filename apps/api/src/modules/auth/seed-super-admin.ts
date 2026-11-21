import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '@gym/db';
import { z } from 'zod';
import type { PasswordHasher } from './password';

/**
 * TD-027: the controlled seed process for the FIRST Super Admin.
 *  - Runs as the migrator role (only it may write platform_admins).
 *  - Does nothing if any Super Admin already exists.
 *  - Never logs the password. 2FA enrolment is forced at first sign-in (TD-029).
 */
export const seedInputSchema = z.object({
  email: z.email().transform((value) => value.toLowerCase()),
  name: z.string().trim().min(1).max(200),
  password: z.string().min(12).max(128),
});

export type SeedResult = { created: true; userId: string } | { created: false; reason: string };

export async function seedFirstSuperAdmin(
  migratorDb: DatabaseClient,
  hasher: PasswordHasher,
  rawInput: z.input<typeof seedInputSchema>,
): Promise<SeedResult> {
  const input = seedInputSchema.parse(rawInput);
  const passwordHash = await hasher.hash(input.password);

  return migratorDb.$transaction(async (tx) => {
    // Serialise concurrent seed runs.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('seed-first-super-admin'))`;
    if ((await tx.platformAdmin.count()) > 0) {
      return { created: false, reason: 'a Super Admin already exists' } as const;
    }
    if (await tx.user.findUnique({ where: { email: input.email } })) {
      return { created: false, reason: 'a user with this email already exists' } as const;
    }
    const userId = randomUUID();
    await tx.user.create({ data: { id: userId, email: input.email, name: input.name } });
    await tx.account.create({
      data: {
        id: randomUUID(),
        userId,
        accountId: userId,
        providerId: 'credential',
        password: passwordHash,
      },
    });
    await tx.platformAdmin.create({ data: { userId } });
    return { created: true, userId } as const;
  });
}
