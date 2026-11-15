// Guards against file-encoding problems that some tools tolerate and others reject.
//  - No UTF-8 byte-order mark (BOM) in any tracked text file. Windows PowerShell 5.1
//    adds one with `Set-Content -Encoding utf8`, and strict JSON readers (e.g. pnpm/action-setup
//    in CI) then fail.
//  - Every tracked .json file must be valid, strict JSON.
// Runs with plain Node (no dependencies) so CI can run it before installing anything.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const binary = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|pdf|zip)$/i;
const problems = [];

for (const file of files) {
  if (binary.test(file)) continue;
  const bytes = readFileSync(file);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    problems.push(`${file}: starts with a UTF-8 BOM (save as UTF-8 without BOM)`);
  }
  if (file.endsWith('.json')) {
    try {
      JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      problems.push(`${file}: invalid JSON (${error.message})`);
    }
  }
}

if (problems.length > 0) {
  console.error(`File checks failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.warn(`File checks passed (${files.length} tracked files).`);
