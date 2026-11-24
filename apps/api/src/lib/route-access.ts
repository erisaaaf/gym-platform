import type { FastifyInstance, preHandlerHookHandler, RouteOptions } from 'fastify';

/**
 * Explicit route classification (security review M1).
 *
 * Every `/v1` route must either
 *   - run a guard created by the auth/authorization modules (marked with GUARD below), or
 *   - be declared public with `config: { access: 'public', reason: '...' }`.
 * Anything else makes `buildApp` throw at startup, so a forgotten guard can never ship.
 * Routes outside `/v1` (e.g. /health) are infrastructure and are listed explicitly.
 */

export type GuardKind = 'session' | 'platform-permission' | 'gym-permission' | 'gym-access';

/** Guard kinds that satisfy the gym-route rule (3a). */
const GYM_GUARD_KINDS: ReadonlySet<GuardKind> = new Set(['gym-permission', 'gym-access']);

/**
 * Registry of real guards (L-3a-3). The kind is kept in this module-private WeakMap, not on
 * the function, so it cannot be copied to another function or set with defineProperty.
 * Only the auth and authorization modules may import `markGuard` (ESLint +
 * test/architecture.test.ts).
 */
const guards = new WeakMap<object, GuardKind>();

/** Marks a preHandler as an authentication/authorization guard. */
export function markGuard<T extends (...args: never[]) => unknown>(kind: GuardKind, handler: T): T {
  if (guards.has(handler)) throw new Error('This guard is already registered');
  guards.set(handler, kind);
  return handler;
}

export function guardKindOf(handler: unknown): GuardKind | undefined {
  return typeof handler === 'function' ? guards.get(handler) : undefined;
}

export interface PublicRouteConfig {
  access: 'public';
  /** Why this route is safe without a guard. Required, reviewed in code review. */
  reason: string;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: 'public';
    reason?: string;
  }
}

/**
 * Infrastructure routes outside /v1 that are deliberately public, as "METHOD url":
 *  - health checks (no data);
 *  - the CORS preflight route added by @fastify/cors (returns CORS headers only).
 */
export const PUBLIC_INFRASTRUCTURE_ROUTES = new Set([
  'GET /health',
  'HEAD /health',
  'GET /health/ready',
  'HEAD /health/ready',
  'OPTIONS *',
]);

export class UnclassifiedRouteError extends Error {
  constructor(method: string, url: string) {
    super(
      `Route ${method} ${url} has no authentication guard and is not declared public. ` +
        "Add a guard from the auth/authz modules or config: { access: 'public', reason }.",
    );
    this.name = 'UnclassifiedRouteError';
  }
}

export interface RouteAccessRecord {
  method: string;
  url: string;
  access: 'public' | GuardKind;
}

const asArray = (value: RouteOptions['preHandler']): unknown[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/**
 * The ONLY wildcard routes allowed, as exact "METHOD url" pairs or exact URLs:
 *  - the two auth catch-alls (404 for every non-allow-listed auth path), registered with
 *    `app.all`, so any method is accepted for exactly these two URLs;
 *  - the CORS preflight route `OPTIONS *` added by @fastify/cors.
 */
const ALLOWED_WILDCARD_URLS = new Set(['/v1/auth/*', '/v1/platform/auth/*']);
const isAllowedWildcard = (methods: string, url: string) =>
  ALLOWED_WILDCARD_URLS.has(url) || (methods === 'OPTIONS' && url === '*');

/** A route segment that could match more than one literal name. */
const isDynamicSegment = (segment: string) => segment.startsWith(':') || /[(*]/.test(segment);

/** `:gymId` anywhere in the pattern, not followed by more name characters (not `:gymIdentifier`). */
const GYM_ID_PARAM = /:gymid(?![a-z0-9_$])/;

export class GymRouteGuardError extends Error {
  constructor(method: string, url: string, detail: string) {
    super(`Route ${method} ${url}: ${detail}`);
    this.name = 'GymRouteGuardError';
  }
}

/**
 * Gym routes (M1/M4 gap fix 3a): anything under /v1/gyms, or carrying a `:gymId` parameter,
 * must run a gym-permission guard. A session-only guard or a public declaration is refused.
 *
 * Matching is done on a normalised URL (lower case, duplicate slashes collapsed) so variants
 * cannot slip through. Applies to EVERY route, whatever its root (fix H-3a-1), so patterns
 * that could match /v1/gyms/... requests without naming them are refused:
 *  - a parameter, regex or wildcard as the first path segment (`/*`, `/v1*`, `/:version/...`);
 *  - the same as the segment after /v1 (`/v1/:resource/...`);
 *  - any wildcard except the exact allowed ones (`ALLOWED_WILDCARD_URLS`, `OPTIONS *`).
 */
function checkGymRoute(methods: string, url: string, routeGuards: GuardKind[], isPublic: boolean) {
  if (url.includes('*') && !isAllowedWildcard(methods, url)) {
    throw new GymRouteGuardError(
      methods,
      url,
      'wildcards are only allowed for the two auth catch-alls and OPTIONS *',
    );
  }
  if (methods === 'OPTIONS' && url === '*') return; // CORS preflight (exact exception)

  const normalised = url.toLowerCase().replace(/\/{2,}/g, '/');
  const segments = normalised.split('/');
  const first = segments[1] ?? '';
  if (isDynamicSegment(first)) {
    throw new GymRouteGuardError(
      methods,
      url,
      'the first path segment must be a static name (a parameter, regex or wildcard there could match /v1/gyms/...)',
    );
  }
  if (first === 'v1' && isDynamicSegment(segments[2] ?? '')) {
    throw new GymRouteGuardError(
      methods,
      url,
      'the first segment after /v1 must be a static name (a parameter, regex or wildcard there could match /v1/gyms/...)',
    );
  }

  const isGymRoute =
    normalised === '/v1/gyms' ||
    normalised.startsWith('/v1/gyms/') ||
    GYM_ID_PARAM.test(normalised);
  if (!isGymRoute) return;
  if (isPublic) {
    throw new GymRouteGuardError(methods, url, 'gym routes cannot be declared public');
  }
  if (!routeGuards.some((kind) => GYM_GUARD_KINDS.has(kind))) {
    throw new GymRouteGuardError(
      methods,
      url,
      'gym routes must use a gym-permission guard (requireGymPermission or requireGymAccess); a session-only guard is not enough',
    );
  }
}

/** Installs the startup check. Returns the live list of classified routes (for tests). */
export function enforceRouteClassification(app: FastifyInstance): RouteAccessRecord[] {
  const records: RouteAccessRecord[] = [];
  app.addHook('onRoute', (route) => {
    const methods = ([] as string[]).concat(route.method).join(',');
    const url = route.url;
    const routeGuards = asArray(route.preHandler as preHandlerHookHandler | preHandlerHookHandler[])
      .map(guardKindOf)
      .filter((kind): kind is GuardKind => kind !== undefined);
    const declaredPublic = route.config?.access === 'public';

    checkGymRoute(methods, url, routeGuards, declaredPublic);

    if (routeGuards.length > 0 && declaredPublic) {
      throw new Error(`Route ${methods} ${url} is both guarded and declared public`);
    }
    if (routeGuards.length > 0) {
      records.push({ method: methods, url, access: routeGuards[routeGuards.length - 1]! });
      return;
    }
    if (declaredPublic) {
      if (!route.config?.reason || route.config.reason.trim().length < 10) {
        throw new Error(`Public route ${methods} ${url} must state a reason`);
      }
      records.push({ method: methods, url, access: 'public' });
      return;
    }
    if (!url.startsWith('/v1') && PUBLIC_INFRASTRUCTURE_ROUTES.has(`${methods} ${url}`)) {
      records.push({ method: methods, url, access: 'public' });
      return;
    }
    throw new UnclassifiedRouteError(methods, url);
  });
  return records;
}
