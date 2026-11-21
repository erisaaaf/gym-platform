// Option B: store SHA-256(token) instead of the token in the `session` table.
// Wraps a Better Auth adapter factory; rewrites only the `token` field of the `session` model.
import { createHash } from 'node:crypto';

const PREFIX = 'sha256:';
export const hashToken = (t: string) => PREFIX + createHash('sha256').update(t).digest('base64url');

type Where = { field: string; value: unknown; operator?: string; connector?: string };

function hashWhere(where: Where[] | undefined, map: Map<string, string>) {
  return where?.map((w) => {
    if (w.field !== 'token') return w;
    const conv = (v: unknown) => {
      if (typeof v !== 'string') return v;
      const h = hashToken(v);
      map.set(h, v);
      return h;
    };
    return { ...w, value: Array.isArray(w.value) ? w.value.map(conv) : conv(w.value) };
  });
}
const restore = (row: any, map: Map<string, string>) =>
  row && typeof row.token === 'string' && map.has(row.token)
    ? { ...row, token: map.get(row.token) }
    : row;

function wrap(adapter: any): any {
  const isSession = (m: string) => m === 'session';
  return {
    ...adapter,
    async create(args: any) {
      if (!isSession(args.model) || typeof args.data?.token !== 'string')
        return adapter.create(args);
      const raw = args.data.token;
      const row = await adapter.create({ ...args, data: { ...args.data, token: hashToken(raw) } });
      return row ? { ...row, token: raw } : row;
    },
    async findOne(args: any) {
      if (!isSession(args.model)) return adapter.findOne(args);
      const map = new Map<string, string>();
      return restore(await adapter.findOne({ ...args, where: hashWhere(args.where, map) }), map);
    },
    async findMany(args: any) {
      if (!isSession(args.model)) return adapter.findMany(args);
      const map = new Map<string, string>();
      const rows = await adapter.findMany({ ...args, where: hashWhere(args.where, map) });
      return rows.map((r: any) => restore(r, map));
    },
    async update(args: any) {
      if (!isSession(args.model)) return adapter.update(args);
      const map = new Map<string, string>();
      const upd = args.update?.token
        ? { ...args.update, token: hashToken(args.update.token) }
        : args.update;
      return restore(
        await adapter.update({ ...args, where: hashWhere(args.where, map), update: upd }),
        map,
      );
    },
    async updateMany(args: any) {
      if (!isSession(args.model)) return adapter.updateMany(args);
      return adapter.updateMany({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async delete(args: any) {
      if (!isSession(args.model)) return adapter.delete(args);
      return adapter.delete({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async deleteMany(args: any) {
      if (!isSession(args.model)) return adapter.deleteMany(args);
      return adapter.deleteMany({ ...args, where: hashWhere(args.where, new Map()) });
    },
    async count(args: any) {
      if (!isSession(args.model)) return adapter.count(args);
      return adapter.count({ ...args, where: hashWhere(args.where, new Map()) });
    },
    ...(adapter.consumeOne && {
      async consumeOne(args: any) {
        if (!isSession(args.model)) return adapter.consumeOne(args);
        const map = new Map<string, string>();
        return restore(
          await adapter.consumeOne({ ...args, where: hashWhere(args.where, map) }),
          map,
        );
      },
    }),
    async transaction(cb: any) {
      return adapter.transaction((tx: any) => cb(wrap(tx)));
    },
  };
}

export const hashedSessionTokens = (factory: any) => (options: any) => wrap(factory(options));
