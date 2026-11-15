import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Prisma CLI configuration (Prisma 7+). The CLI always runs as the migrator role.
//
// DATABASE_URL is read leniently on purpose: `prisma generate` only reads the schema and
// never connects, so it must work without database credentials (fresh clones, CI lint and
// typecheck steps, Turborepo's strict environment mode). Commands that do connect
// (migrate, studio) fail with a clear error from Prisma when the URL is missing.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
