import { hash } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '../../src/lib/errors';
import { ARGON2_OPTIONS, createPasswordHasher, HashLimiter } from '../../src/modules/auth/password';

describe('password hashing (TD-025: Argon2id, m=19 MiB, t=2, p=1)', () => {
  const hasher = createPasswordHasher();

  it('creates Argon2id hashes with the approved parameters and a random salt', async () => {
    const a = await hasher.hash('correct horse battery staple');
    const b = await hasher.hash('correct horse battery staple');
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(a).not.toBe(b);
  });

  it('verifies the correct password and rejects incorrect ones', async () => {
    const stored = await hasher.hash('correct horse battery staple');
    expect(await hasher.verify({ hash: stored, password: 'correct horse battery staple' })).toBe(
      true,
    );
    for (const wrong of [
      'correct horse battery stapl',
      'Correct horse battery staple',
      '',
      ' correct horse battery staple',
    ]) {
      expect(await hasher.verify({ hash: stored, password: wrong })).toBe(false);
    }
  });

  it('treats canonically equivalent Unicode input as the same password (NFKC)', async () => {
    const stored = await hasher.hash('café au lait 1234');
    expect(await hasher.verify({ hash: stored, password: 'café au lait 1234' })).toBe(true);
  });

  it('still verifies existing hashes made with other Argon2id parameters', async () => {
    const older = await hash('an older account password', {
      ...ARGON2_OPTIONS,
      memoryCost: 65_536,
      timeCost: 3,
    });
    expect(older).toContain('m=65536,t=3,p=1');
    expect(await hasher.verify({ hash: older, password: 'an older account password' })).toBe(true);
    expect(await hasher.verify({ hash: older, password: 'wrong' })).toBe(false);
  });

  it('rejects anything that is not an Argon2id hash', async () => {
    const argon2i = await hash('pw-pw-pw-pw-pw', { ...ARGON2_OPTIONS, algorithm: 1 });
    const scrypt = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4:' + 'ab'.repeat(64);
    for (const stored of [argon2i, scrypt, '', 'plain-text-password']) {
      expect(await hasher.verify({ hash: stored, password: 'pw-pw-pw-pw-pw' })).toBe(false);
    }
  });
});

describe('HashLimiter (resource control)', () => {
  it('runs at most maxConcurrent tasks at once', async () => {
    const limiter = new HashLimiter(2, 10);
    let running = 0;
    let peak = 0;
    const task = () =>
      limiter.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running -= 1;
      });
    await Promise.all(Array.from({ length: 8 }, task));
    expect(peak).toBe(2);
  });

  it('fails fast with 503 when the queue is full instead of piling up work', async () => {
    const limiter = new HashLimiter(1, 1);
    let release!: () => void;
    const blocker = limiter.run(() => new Promise<void>((resolve) => (release = resolve)));
    const queued = limiter.run(async () => 'queued');
    await expect(limiter.run(async () => 'rejected')).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    release();
    await blocker;
    await expect(queued).resolves.toBe('queued');
  });
});
