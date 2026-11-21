import { hash, verify } from '@node-rs/argon2';
import { ServiceUnavailableError } from '../../lib/errors';

/**
 * TD-025: Argon2id with OWASP's recommended configuration.
 * m = 19 MiB, t = 2, p = 1. Parameters are stored in each hash (PHC string), so they can be
 * raised later and older hashes still verify.
 */
export const ARGON2_OPTIONS = {
  algorithm: 2, // Algorithm.Argon2id (a const enum, which cannot be imported here)
  memoryCost: 19_456, // KiB = 19 MiB
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

/**
 * Resource control: each hash uses 19 MiB and a libuv worker thread. Without a cap, a burst
 * of login attempts could exhaust memory. At most `maxConcurrent` hashes run at once; up to
 * `maxQueued` wait; beyond that requests fail fast with 503 instead of piling up.
 * Rate limiting (per IP) sits in front of this.
 */
export class HashLimiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    readonly maxConcurrent: number,
    readonly maxQueued: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.waiting.length >= this.maxQueued) {
        throw new ServiceUnavailableError('Too many sign-in attempts in progress, try again');
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

export interface PasswordHasher {
  hash: (password: string) => Promise<string>;
  verify: (input: { hash: string; password: string }) => Promise<boolean>;
}

export function createPasswordHasher(limiter = new HashLimiter(4, 64)): PasswordHasher {
  return {
    hash: (password) => limiter.run(() => hash(password.normalize('NFKC'), ARGON2_OPTIONS)),
    verify: ({ hash: stored, password }) =>
      limiter.run(async () => {
        // Only Argon2id hashes are valid in this system. Anything else fails verification.
        if (!stored.startsWith('$argon2id$')) return false;
        try {
          return await verify(stored, password.normalize('NFKC'));
        } catch {
          return false;
        }
      }),
  };
}
