import 'server-only';
import { z } from 'zod';

const serverEnvSchema = z.object({
  API_URL: z.url(),
});

/**
 * Server-side environment, validated on first use. A missing or invalid value fails
 * with a clear message instead of producing broken pages.
 */
export function serverEnv() {
  const result = serverEnvSchema.safeParse({ API_URL: process.env.API_URL });
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return result.data;
}
