// TD-023: better-auth and every @better-auth/* package must resolve to ONE exact version,
// and the API must pin it exactly (no ^ or ~). Runs with plain Node (no dependencies).
import { readFileSync } from 'node:fs';

const lock = readFileSync('pnpm-lock.yaml', 'utf8');
const pkg = JSON.parse(readFileSync('apps/api/package.json', 'utf8'));
const problems = [];

const declared = pkg.dependencies?.['better-auth'];
if (!declared || !/^\d+\.\d+\.\d+$/.test(declared)) {
  problems.push(`apps/api must pin better-auth to an exact version (found "${declared}")`);
}

const versions = new Map();
// @better-auth/utils is a shared helper library that upstream versions separately (0.x).
const independentlyVersioned = new Set(['@better-auth/utils']);
for (const match of lock.matchAll(
  /^ {2}'?((?:@better-auth\/[a-z0-9-]+)|better-auth)@(\d+\.\d+\.\d+[^:'(]*)/gm,
)) {
  const [, name, version] = match;
  if (independentlyVersioned.has(name)) continue;
  if (!versions.has(name)) versions.set(name, new Set());
  versions.get(name).add(version);
}
const all = new Set([...versions.values()].flatMap((v) => [...v]));
if (all.size !== 1) {
  problems.push(
    `Better Auth packages resolve to different versions: ${[...versions].map(([n, v]) => `${n}@${[...v].join('|')}`).join(', ')}`,
  );
} else if (declared && !all.has(declared)) {
  problems.push(`lockfile has ${[...all][0]} but apps/api declares ${declared}`);
}
if ([...all].some((v) => /-(alpha|beta|rc|canary)/.test(v)))
  problems.push('pre-release Better Auth version');

if (problems.length > 0) {
  console.error(`Better Auth version check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.warn(
  `Better Auth version check passed (${[...versions.keys()].length} packages at ${[...all][0]}).`,
);
