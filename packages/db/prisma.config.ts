import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

// Prisma CLI configuration (Prisma 7+). The CLI always runs as the migrator role.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: env('DATABASE_URL'),
  },
});
