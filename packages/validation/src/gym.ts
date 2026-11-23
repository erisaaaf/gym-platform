import { z } from 'zod';

/**
 * Gym (tenant) validation, shared by the API (authoritative) and the apps (UX only).
 * Mirrors the CHECK constraints in the tenancy_core migration; a database test keeps the two
 * in sync. Changing a list here requires a migration as well.
 */

/** ISO 4217. Pilot: EUR only (approved 2026-11-22). */
export const SUPPORTED_CURRENCIES = ['EUR'] as const;
/** BCP 47. Pilot: English, Albanian, German (approved 2026-11-22). */
export const SUPPORTED_LOCALES = ['en', 'sq', 'de'] as const;
/** Slugs that would collide with routes or subdomains. */
export const RESERVED_SLUGS = [
  'api',
  'admin',
  'platform',
  'www',
  'app',
  'auth',
  'static',
  'assets',
] as const;

export const GYM_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** Coarse format, identical to the database CHECK. The real check is isSupportedTimeZone. */
export const TIMEZONE_FORMAT = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;
// eslint-disable-next-line no-control-regex -- deliberately matches control characters
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * IANA time zone accepted by Node's built-in time zone database (ICU), including legitimate
 * aliases such as Europe/Kyiv or Asia/Kolkata that `Intl.supportedValuesOf('timeZone')` does
 * not list (it lists ICU's canonical, sometimes older, names). `UTC` is always accepted.
 * Values are stored as given, never rewritten to another alias.
 */
export function isSupportedTimeZone(value: string): boolean {
  if (value === 'UTC') return true;
  if (value.length > 64 || !TIMEZONE_FORMAT.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const gymSlugSchema = z
  .string()
  .min(3)
  .max(50)
  .regex(GYM_SLUG_PATTERN, 'lowercase letters, digits and single hyphens only')
  .refine((slug) => !(RESERVED_SLUGS as readonly string[]).includes(slug), 'this slug is reserved');

export const gymNameSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((name) => name === name.trim(), 'must not start or end with whitespace')
  .refine((name) => !CONTROL_CHARACTERS.test(name), 'must not contain control characters');

export const timeZoneSchema = z.string().refine(isSupportedTimeZone, 'unknown time zone');
export const currencySchema = z.enum(SUPPORTED_CURRENCIES);
export const localeSchema = z.enum(SUPPORTED_LOCALES);

/** Gym fields as created/updated by the platform (Super Admin features, Phase 3). */
export const gymAttributesSchema = z.object({
  slug: gymSlugSchema,
  name: gymNameSchema,
  timezone: timeZoneSchema,
  currency: currencySchema,
  defaultLocale: localeSchema,
});
export type GymAttributes = z.infer<typeof gymAttributesSchema>;

/** Membership as exposed by the API: no user ID, name, e-mail or authentication data. */
export const membershipResponseSchema = z.object({
  id: z.uuid(),
  status: z.enum(['INVITED', 'ACTIVE', 'DISABLED']),
  roles: z.array(z.enum(['OWNER', 'ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER'])),
  joinedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type MembershipResponse = z.infer<typeof membershipResponseSchema>;
