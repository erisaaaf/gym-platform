// Creates a local .env next to every .env.example that does not have one yet.
// Never overwrites an existing .env. Run with: pnpm setup
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const roots = ['apps', 'packages'];
let created = 0;

for (const root of roots) {
  if (!existsSync(root)) continue;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const example = join(dir, '.env.example');
    const target = join(dir, '.env');
    if (existsSync(example) && !existsSync(target)) {
      copyFileSync(example, target);
      console.warn(`created ${target}`);
      created += 1;
    }
  }
}

console.warn(created === 0 ? 'All .env files already exist.' : `Created ${created} .env file(s).`);
