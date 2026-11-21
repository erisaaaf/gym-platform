// Argon2id load benchmark (TD-025). Not part of CI; run manually on the target hardware:
//   pnpm --filter @gym/api bench:password
// Simulates bursts of concurrent logins through the same limiter the API uses.
import { availableParallelism } from 'node:os';
import { createPasswordHasher, HashLimiter } from '../src/modules/auth/password';

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;

async function main() {
  console.warn(
    `node ${process.version}, ${process.platform}/${process.arch}, ${availableParallelism()} CPUs, UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? '4 (default)'}`,
  );
  const stored = await createPasswordHasher().hash('correct horse battery staple');

  for (const [label, burst] of [
    ['single', 1],
    ['10 concurrent logins', 10],
    ['50 concurrent logins', 50],
    ['200 concurrent logins (attack burst)', 200],
  ] as const) {
    const hasher = createPasswordHasher(new HashLimiter(4, 64));
    const latencies: number[] = [];
    let rejected = 0;
    let peakRss = process.memoryUsage().rss;
    const timer = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 5);
    const start = performance.now();
    await Promise.all(
      Array.from({ length: burst }, async () => {
        const t0 = performance.now();
        try {
          await hasher.verify({ hash: stored, password: 'correct horse battery staple' });
          latencies.push(performance.now() - t0);
        } catch {
          rejected += 1;
        }
      }),
    );
    clearInterval(timer);
    const total = performance.now() - start;
    latencies.sort((a, b) => a - b);
    console.warn(
      `${label.padEnd(38)} ok=${String(latencies.length).padStart(3)} rejected(503)=${String(rejected).padStart(3)} ` +
        `p50=${percentile(latencies, 50).toFixed(0)}ms p95=${percentile(latencies, 95).toFixed(0)}ms ` +
        `throughput=${((latencies.length / total) * 1000).toFixed(1)}/s peakRSS=${(peakRss / 1048576).toFixed(0)}MiB`,
    );
  }
}

void main();
