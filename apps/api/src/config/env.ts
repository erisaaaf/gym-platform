import { z } from 'zod';

const commaSeparatedUrls = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.url()));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z
    .url()
    .refine((url) => url.startsWith('postgresql://') || url.startsWith('postgres://'), {
      message: 'must be a postgresql:// connection string',
    }),
  CORS_ORIGINS: commaSeparatedUrls,
  /** Public origin of the API itself (e.g. https://api.example.com). */
  API_PUBLIC_URL: z.url(),
  /** Signs session tokens (TD-024). At least 32 characters; never a placeholder. */
  BETTER_AUTH_SECRET: z
    .string()
    .min(32, 'must be at least 32 characters')
    .refine((value) => !/change[-_ ]?me|example|placeholder|secret123/i.test(value), {
      message: 'looks like a placeholder; generate a random value',
    }),
  /** Browser origins of the Gym Dashboard (and other `app` surface web clients). */
  APP_TRUSTED_ORIGINS: commaSeparatedUrls,
  /** Browser origins of the Super Admin app. */
  PLATFORM_TRUSTED_ORIGINS: commaSeparatedUrls,
  /**
   * Reverse proxies whose X-Forwarded-For is trusted (IPs or CIDRs, comma-separated).
   * Empty: the TCP peer address is the client IP.
   */
  TRUSTED_PROXIES: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
});

export type Env = z.infer<typeof envSchema>;

export class InvalidEnvironmentError extends Error {
  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'InvalidEnvironmentError';
  }
}

/**
 * Validates environment variables once at startup. The API fails fast with a list of
 * every problem instead of crashing later in the middle of a request.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new InvalidEnvironmentError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  return result.data;
}
