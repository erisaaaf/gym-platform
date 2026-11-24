import {
  gymPermissionsFor,
  isGymPermission,
  isScopedPermission,
  type GymRole,
} from '@gym/permissions';
import type { FastifyRequest } from 'fastify';
import { ForbiddenError } from '../lib/errors';

/**
 * Scoped data access (security review M4, Phase 2 Step 3).
 *
 * The guard turns the caller's permissions into an ACCESS OBJECT: which gym, which user, and
 * which subset of a resource ("scope") the request may touch. Repositories accept only these
 * objects and build their database filters from them.
 *
 * Trust rules:
 *  - Access objects are created only in this module (`GymAccessImpl` is not exported, and its
 *    constructor needs the module-private `ISSUE` key). Every issued object is recorded in the
 *    module-private `issued` WeakSet; `assertIssued` rejects anything else, including casts.
 *  - Objects are frozen; their values live in private fields behind getters.
 *  - The user ID comes only from the verified session, the gym ID only from the path value the
 *    authorization module validated against the database (`VerifiedGymMember`).
 *  - A route lists the permissions it accepts (`allow`); only those are considered, so a
 *    self-only route can never produce an all-scope object.
 *
 * TypeScript limits: types disappear at runtime and casts are always possible, which is why
 * repositories re-check every object with `assertIssued`. Code that is deliberately malicious
 * and runs in this process can still reach PostgreSQL as gym_app (finding I-1).
 */

// ---------------------------------------------------------------------------------------------
// Scopes per resource. Adding a scope kind (e.g. 'assigned') makes every exhaustive switch in
// the repositories fail to compile until it is handled.
// ---------------------------------------------------------------------------------------------

export type AllScope = Readonly<{ kind: 'all' }>;
export type SelfScope = Readonly<{ kind: 'self'; userId: string }>;

interface ScopeByResource {
  memberships: AllScope | SelfScope;
}

export type Resource = keyof ScopeByResource;
export type ScopeOf<R extends Resource> = ScopeByResource[R];
type ScopeKind = ScopeOf<Resource>['kind'];

/**
 * Permission → scope, per resource, broadest first. The ONLY place where a permission becomes a
 * scope. Frozen. Checked at module load: an unscoped permission maps to 'all', a `.self`
 * permission to 'self' (and nothing else may map to 'self').
 */
const SCOPE_TABLE = {
  memberships: [
    ['memberships.read', 'all'],
    ['memberships.read.self', 'self'],
  ],
} as const satisfies { [R in Resource]: readonly (readonly [string, ScopeOf<R>['kind']])[] };

type Table = typeof SCOPE_TABLE;
type Entry<R extends Resource> = Table[R][number];
export type PermissionFor<R extends Resource> = Entry<R>[0];
type KindFor<R extends Resource, P> = Extract<Entry<R>, readonly [P, string]>[1];
export type ScopeFor<R extends Resource, P> = Extract<ScopeOf<R>, { kind: KindFor<R, P> }>;

export class ScopeTableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeTableError';
  }
}

function validateScopeTable() {
  for (const [resource, entries] of Object.entries(SCOPE_TABLE)) {
    const seen = new Set<string>();
    for (const [permission, kind] of entries) {
      if (!isGymPermission(permission)) {
        throw new ScopeTableError(`${resource}: unknown permission ${permission}`);
      }
      if (seen.has(permission)) throw new ScopeTableError(`${resource}: duplicate ${permission}`);
      seen.add(permission);
      const expected: ScopeKind | undefined = !isScopedPermission(permission)
        ? 'all'
        : permission.endsWith('.self')
          ? 'self'
          : undefined;
      if (expected === undefined || expected !== kind) {
        throw new ScopeTableError(
          `${resource}: ${permission} must not map to scope '${kind}' (expected ${expected ?? 'no mapping'})`,
        );
      }
    }
  }
  Object.freeze(SCOPE_TABLE);
  for (const entries of Object.values(SCOPE_TABLE)) {
    Object.freeze(entries);
    for (const entry of entries) Object.freeze(entry);
  }
}
validateScopeTable();

// ---------------------------------------------------------------------------------------------
// Access objects
// ---------------------------------------------------------------------------------------------

const ISSUE = Symbol('gym-access.issue');
const issued = new WeakSet<object>();

class GymAccessImpl<R extends Resource, S extends ScopeOf<R>> {
  readonly #resource: R;
  readonly #gymId: string;
  readonly #actorUserId: string;
  readonly #scope: S;

  constructor(key: typeof ISSUE, resource: R, gymId: string, actorUserId: string, scope: S) {
    if (key !== ISSUE) throw new AccessObjectError();
    this.#resource = resource;
    this.#gymId = gymId;
    this.#actorUserId = actorUserId;
    this.#scope = Object.freeze({ ...scope });
    Object.freeze(this);
    issued.add(this);
  }

  get resource(): R {
    return this.#resource;
  }
  /** The gym validated by the guard (lower-case UUID). */
  get gymId(): string {
    return this.#gymId;
  }
  /** The authenticated user (from the verified session). */
  get actorUserId(): string {
    return this.#actorUserId;
  }
  get scope(): S {
    return this.#scope;
  }
}

/** A trusted access object. Only a type: no code outside this module can construct one. */
export type GymAccess<R extends Resource, S extends ScopeOf<R> = ScopeOf<R>> = GymAccessImpl<R, S>;

/** Thrown when something that is not a genuine access object reaches a repository (500). */
export class AccessObjectError extends Error {
  constructor(detail = 'not an issued access object') {
    super(`Invalid gym access object: ${detail}`);
    this.name = 'AccessObjectError';
  }
}

/**
 * Repositories call this first. Checks that `value` was issued by a guard in this module, is
 * for `resource`, and (when given) has one of the expected scope kinds. A self scope must
 * belong to the actor.
 */
export function assertIssued<R extends Resource, K extends ScopeOf<R>['kind']>(
  value: unknown,
  resource: R,
  kinds?: readonly K[],
): asserts value is GymAccess<R, Extract<ScopeOf<R>, { kind: K }>> {
  if (typeof value !== 'object' || value === null || !issued.has(value)) {
    throw new AccessObjectError();
  }
  const access = value as GymAccessImpl<Resource, ScopeOf<Resource>>;
  if (access.resource !== resource) throw new AccessObjectError('wrong resource');
  const scope = access.scope;
  if (kinds && !(kinds as readonly string[]).includes(scope.kind)) {
    throw new AccessObjectError('scope not allowed here');
  }
  if (scope.kind === 'self' && scope.userId !== access.actorUserId) {
    throw new AccessObjectError('self scope does not belong to the actor');
  }
}

// ---------------------------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------------------------

/** What the authorization module has verified for this request (session + database). */
export interface VerifiedGymMember {
  userId: string;
  gymId: string;
  roles: readonly GymRole[];
}

export type VerifyGymMember = (request: FastifyRequest) => Promise<VerifiedGymMember>;

export interface GymAccessOptions<R extends Resource, P extends PermissionFor<R>> {
  resource: R;
  /** The permissions this route accepts. Only these are considered. */
  allow: readonly [P, ...P[]];
}

const GUARD_TYPE: unique symbol = Symbol('gym-access.guard-type');

/** A preHandler that issues access objects of type GymAccess<R, S>. */
export type GymAccessGuard<R extends Resource, S extends ScopeOf<R>> = ((
  request: FastifyRequest,
) => Promise<void>) & { readonly [GUARD_TYPE]?: { resource: R; scope: S } };

/** Request → (guard that issued it, access object). Module-private. */
const issuedFor = new WeakMap<FastifyRequest, { guard: object; access: object }>();

export class GymAccessConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GymAccessConfigError';
  }
}

/**
 * Builds the `requireGymAccess` factory. Called ONCE, by the authorization module, with its
 * verified-member check. Only modules/authz may import this (ESLint + architecture test):
 * whoever calls it decides how members are verified.
 */
export function createGymAccessGuards(
  verify: VerifyGymMember,
  mark: <T extends (request: FastifyRequest) => Promise<void>>(guard: T) => T,
) {
  return function requireGymAccess<R extends Resource, P extends PermissionFor<R>>(
    options: GymAccessOptions<R, P>,
  ): GymAccessGuard<R, ScopeFor<R, P>> {
    const { resource } = options;
    const entries = (SCOPE_TABLE as Record<string, readonly (readonly [string, ScopeKind])[]>)[
      resource
    ];
    if (!entries) throw new GymAccessConfigError(`Unknown resource: ${String(resource)}`);
    const allow = [...(options.allow ?? [])] as string[];
    if (allow.length === 0) throw new GymAccessConfigError(`${resource}: allow must not be empty`);
    if (new Set(allow).size !== allow.length) {
      throw new GymAccessConfigError(`${resource}: duplicate permission in allow`);
    }
    for (const permission of allow) {
      if (!entries.some(([p]) => p === permission)) {
        throw new GymAccessConfigError(
          `${resource}: "${permission}" has no scope mapping for this resource`,
        );
      }
    }
    // Broadest first, in table order (never in the order the route listed them).
    const candidates = entries.filter(([p]) => allow.includes(p));

    const guard = mark(async (request: FastifyRequest) => {
      const member = await verify(request);
      const held = gymPermissionsFor(member.roles);
      const match = candidates.find(([p]) => held.has(p as never));
      if (!match) throw new ForbiddenError();
      const kind = match[1];
      const scope: ScopeOf<Resource> =
        kind === 'all' ? { kind: 'all' } : { kind: 'self', userId: member.userId };
      const access = new GymAccessImpl(ISSUE, resource, member.gymId, member.userId, scope);
      issuedFor.set(request, { guard, access });
    });
    return guard as GymAccessGuard<R, ScopeFor<R, P>>;
  };
}

/**
 * The access object for this request, issued by `guard`. Throws (500) if the guard did not
 * run for this request, which means the route was wired wrongly: fail closed.
 */
export function accessFor<R extends Resource, S extends ScopeOf<R>>(
  request: FastifyRequest,
  guard: GymAccessGuard<R, S>,
): GymAccess<R, S> {
  const entry = issuedFor.get(request);
  if (!entry || entry.guard !== guard) {
    throw new AccessObjectError('the guard for this route did not run');
  }
  return entry.access as GymAccess<R, S>;
}
