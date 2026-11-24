// Creates the first Super Admin (TD-027). Run once per environment:
//   SEED_DATABASE_URL=<migrator connection> SUPER_ADMIN_EMAIL=... SUPER_ADMIN_NAME=... \
//   SUPER_ADMIN_PASSWORD=... pnpm --filter @gym/api seed:super-admin
// The password is read from the environment and never printed.
import { createPrismaClient } from '@gym/db/client';
import { createPasswordHasher } from '../src/modules/auth/password';
import { seedFirstSuperAdmin } from '../src/modules/auth/seed-super-admin';

async function main() {
  const url = process.env.SEED_DATABASE_URL;
  if (!url) throw new Error('SEED_DATABASE_URL (migrator role) is required');
  const db = createPrismaClient({ connectionString: url });
  try {
    const result = await seedFirstSuperAdmin(db, createPasswordHasher(), {
      email: process.env.SUPER_ADMIN_EMAIL ?? '',
      name: process.env.SUPER_ADMIN_NAME ?? '',
      password: process.env.SUPER_ADMIN_PASSWORD ?? '',
    });
    console.warn(
      result.created
        ? `Super Admin created (user ${result.userId}). Two-factor enrolment is required at first sign-in.`
        : `Nothing created: ${result.reason}.`,
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  // Zod errors list field names, never values.
  console.error(error instanceof Error ? error.message : 'Seed failed');
  process.exit(1);
});
