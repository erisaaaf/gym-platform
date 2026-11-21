import { createHash } from 'node:crypto';

/**
 * TD-024 option B: session tokens are stored only as SHA-256 hashes.
 *
 * This wraps a Better Auth database adapter (its public adapter interface, the one used to
 * write custom adapters). For the `session` model only it:
 *   - replaces `token` with `sha256:` + base64url(SHA-256(token)) on create and update;
 *   - hashes `token` in every `where` clause;
 *   - hands the original token back to Better Auth only when the caller supplied it.
 *
 * Security rules:
 *   - A stored hash is NEVER accepted as a token: a value is always hashed again, so a
 *     stored hash used as input matches nothing. There is deliberately no "already hashed"
 *     shortcut.
 *   - Fail closed: any adapter method this wrapper does not know, called for the session
 *     model, throws instead of passing the raw token through.
 *
 * Upgrade risk: depends on the adapter method list and on the field name `token`.
 * `test/auth/adapter-compat.test.ts` fails when Better Auth's adapter surface changes.
 */

export const SESSION_TOKEN_HASH_PREFIX = 'sha256:';

export function hashSessionToken(token: string): string {
  return SESSION_TOKEN_HASH_PREFIX + createHash('sha256').update(token, 'utf8').digest('base64url');
}

/** Adapter methods as of better-auth 1.7.27. Changes must be reviewed (compat test). */
export const KNOWN_ADAPTER_METHODS = [
  'id',
  'options',
  'createSchema',
  'transaction',
  'create',
  'findOne',
  'findMany',
  'update',
  'updateMany',
  'delete',
  'deleteMany',
  'count',
  'consumeOne',
  'incrementOne',
] as const;

const SESSION_MODEL = 'session';
const TOKEN_FIELD = 'token';

/* eslint-disable @typescript-eslint/no-explicit-any --
   Better Auth's adapter is typed generically per model; this wrapper operates on its
   runtime shape and is covered by integration tests. */
type AnyAdapter = Record<string, any>;
type AnyArgs = Record<string, any>;
type Where = { field: string; value: unknown; operator?: string; connector?: string };

function hashWhere(
  where: Where[] | undefined,
  originals: Map<string, string>,
): Where[] | undefined {
  return where?.map((clause) => {
    if (clause.field !== TOKEN_FIELD) return clause;
    const convert = (value: unknown) => {
      if (typeof value !== 'string') return value;
      const hashed = hashSessionToken(value);
      originals.set(hashed, value);
      return hashed;
    };
    return {
      ...clause,
      value: Array.isArray(clause.value) ? clause.value.map(convert) : convert(clause.value),
    };
  });
}

function restoreToken<T>(row: T, originals: Map<string, string>): T {
  if (row && typeof row === 'object' && TOKEN_FIELD in row) {
    const stored = (row as AnyArgs)[TOKEN_FIELD];
    if (typeof stored === 'string' && originals.has(stored)) {
      return { ...row, [TOKEN_FIELD]: originals.get(stored) };
    }
  }
  return row;
}

function wrapAdapter(adapter: AnyAdapter): AnyAdapter {
  const isSession = (args: AnyArgs | undefined) => args?.model === SESSION_MODEL;

  const handled: AnyAdapter = {
    async create(args: AnyArgs) {
      if (!isSession(args)) return adapter.create(args);
      const raw = args.data?.[TOKEN_FIELD];
      if (typeof raw !== 'string') throw new Error('session create without a token');
      const row = await adapter.create({
        ...args,
        data: { ...args.data, [TOKEN_FIELD]: hashSessionToken(raw) },
      });
      return row ? { ...row, [TOKEN_FIELD]: raw } : row;
    },
    async findOne(args: AnyArgs) {
      if (!isSession(args)) return adapter.findOne(args);
      const originals = new Map<string, string>();
      const row = await adapter.findOne({ ...args, where: hashWhere(args.where, originals) });
      return restoreToken(row, originals);
    },
    async findMany(args: AnyArgs) {
      if (!isSession(args)) return adapter.findMany(args);
      const originals = new Map<string, string>();
      const rows: unknown[] = await adapter.findMany({
        ...args,
        where: hashWhere(args.where, originals),
      });
      return rows.map((row) => restoreToken(row, originals));
    },
    async update(args: AnyArgs) {
      if (!isSession(args)) return adapter.update(args);
      const originals = new Map<string, string>();
      const update =
        typeof args.update?.[TOKEN_FIELD] === 'string'
          ? { ...args.update, [TOKEN_FIELD]: hashSessionToken(args.update[TOKEN_FIELD]) }
          : args.update;
      const row = await adapter.update({
        ...args,
        where: hashWhere(args.where, originals),
        update,
      });
      return restoreToken(row, originals);
    },
    async updateMany(args: AnyArgs) {
      if (!isSession(args)) return adapter.updateMany(args);
      if (args.update && TOKEN_FIELD in args.update) {
        throw new Error('updateMany must not change session tokens');
      }
      return adapter.updateMany({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async delete(args: AnyArgs) {
      if (!isSession(args)) return adapter.delete(args);
      return adapter.delete({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async deleteMany(args: AnyArgs) {
      if (!isSession(args)) return adapter.deleteMany(args);
      return adapter.deleteMany({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async count(args: AnyArgs) {
      if (!isSession(args)) return adapter.count(args);
      return adapter.count({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async consumeOne(args: AnyArgs) {
      if (!isSession(args)) return adapter.consumeOne(args);
      const originals = new Map<string, string>();
      const row = await adapter.consumeOne({ ...args, where: hashWhere(args.where, originals) });
      return restoreToken(row, originals);
    },
    async incrementOne(args: AnyArgs) {
      if (isSession(args)) throw new Error('incrementOne is not supported for sessions');
      return adapter.incrementOne(args);
    },
    async transaction(callback: (tx: AnyAdapter) => Promise<unknown>) {
      return adapter.transaction((tx: AnyAdapter) => callback(wrapAdapter(tx)));
    },
  };

  // Fail closed for any method we do not know about.
  const wrapped: AnyAdapter = {};
  for (const [key, value] of Object.entries(adapter)) {
    if (key in handled) wrapped[key] = handled[key];
    else if (
      typeof value === 'function' &&
      !(KNOWN_ADAPTER_METHODS as readonly string[]).includes(key)
    ) {
      wrapped[key] = (args: AnyArgs, ...rest: unknown[]) => {
        if (isSession(args))
          throw new Error(`Unreviewed adapter method "${key}" called for sessions`);
        return value(args, ...rest);
      };
    } else wrapped[key] = value;
  }
  return wrapped;
}

/** Wraps a Better Auth adapter factory (e.g. `prismaAdapter(...)`). */
export function withHashedSessionTokens<F extends (options: any) => any>(factory: F): F {
  return ((options: unknown) => wrapAdapter(factory(options))) as F;
}
/* eslint-enable @typescript-eslint/no-explicit-any */
