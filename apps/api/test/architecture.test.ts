/**
 * Architecture boundaries for scoped data access (security review M4, paths b–d, L-3a-3).
 *
 * Independent of ESLint: parses every file under src/ with the TypeScript compiler API, so the
 * rules hold even if the lint configuration changes or a rule is disabled inline (inline
 * disables of these rules are rejected here too). No database needed.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(API_ROOT, 'src');

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full);
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name) ? [full] : [];
  });
}

/** Path relative to apps/api, with forward slashes (e.g. `src/modules/gyms/x.ts`). */
const rel = (file: string) => relative(API_ROOT, file).split(sep).join('/');

interface ImportUse {
  file: string;
  /** Package name, or the apps/api-relative path (without extension) for relative imports. */
  target: string;
  names: string[] | 'all';
  line: number;
}

interface SourceFacts {
  imports: ImportUse[];
  rawSql: { file: string; name: string; line: number }[];
  accessCasts: { file: string; line: number }[];
  dbDecorations: { file: string; line: number }[];
  disableComments: { file: string; text: string; line: number }[];
}

const RAW_SQL = new Set([
  '$queryRaw',
  '$queryRawUnsafe',
  '$executeRaw',
  '$executeRawUnsafe',
  '$transaction',
]);
const BOUNDARY_RULES = /no-restricted-imports|no-restricted-syntax/;

function resolveTarget(file: string, specifier: string): string {
  if (!specifier.startsWith('.')) return specifier;
  const target = rel(resolve(dirname(file), specifier));
  return target.replace(/\.(ts|js)$/, '').replace(/\/index$/, '');
}

const emptyFacts = (): SourceFacts => ({
  imports: [],
  rawSql: [],
  accessCasts: [],
  dbDecorations: [],
  disableComments: [],
});

/** Facts for several files read from disk. */
function collect(files: string[]): SourceFacts {
  return collectSources(files.map((file) => ({ file, text: readFileSync(file, 'utf8') })));
}

/** Facts for in-memory sources (used for files on disk and for the checker's own samples). */
function collectSources(entries: { file: string; text: string }[]): SourceFacts {
  const facts = emptyFacts();
  for (const { file, text } of entries) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (node: ts.Node) =>
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const name = rel(file);

    text.split('\n').forEach((lineText, index) => {
      if (/eslint-disable/.test(lineText) && BOUNDARY_RULES.test(lineText)) {
        facts.disableComments.push({ file: name, text: lineText.trim(), line: index + 1 });
      }
      if (/eslint-disable(-next-line|-line)?\s*(\*\/|$)/.test(lineText)) {
        // A blanket disable (no rule list) would also switch off the boundary rules.
        facts.disableComments.push({ file: name, text: lineText.trim(), line: index + 1 });
      }
    });

    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        let names: string[] | 'all' = 'all';
        if (ts.isImportDeclaration(node)) {
          const bindings = node.importClause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings) && !node.importClause?.name) {
            names = bindings.elements.map((e) => (e.propertyName ?? e.name).text);
          }
        } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          names = node.exportClause.elements.map((e) => (e.propertyName ?? e.name).text);
        }
        facts.imports.push({
          file: name,
          target: resolveTarget(file, node.moduleSpecifier.text),
          names,
          line: lineOf(node),
        });
      }
      if (ts.isImportEqualsDeclaration(node)) {
        facts.imports.push({
          file: name,
          target: '<import-equals>',
          names: 'all',
          line: lineOf(node),
        });
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const [arg] = node.arguments;
        facts.imports.push({
          file: name,
          target: arg && ts.isStringLiteral(arg) ? resolveTarget(file, arg.text) : '<dynamic>',
          names: 'all',
          line: lineOf(node),
        });
      }
      if (ts.isPropertyAccessExpression(node) && RAW_SQL.has(node.name.text)) {
        facts.rawSql.push({ file: name, name: node.name.text, line: lineOf(node) });
      }
      if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
        if (RAW_SQL.has(node.argumentExpression.text)) {
          facts.rawSql.push({ file: name, name: node.argumentExpression.text, line: lineOf(node) });
        }
      }
      if (
        (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
        /\bGymAccess(Impl)?\b/.test(node.type.getText(source))
      ) {
        facts.accessCasts.push({ file: name, line: lineOf(node) });
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        /^decorate(Request|Reply)?$/.test(node.expression.name.text)
      ) {
        const [key] = node.arguments;
        if (key && ts.isStringLiteral(key) && /db|prisma|database/i.test(key.text)) {
          facts.dbDecorations.push({ file: name, line: lineOf(node) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return facts;
}

const inZone = (file: string, zones: readonly string[]) =>
  zones.some((zone) => (zone.endsWith('/**') ? file.startsWith(zone.slice(0, -2)) : file === zone));

interface Restriction {
  id: string;
  target: string;
  /** Restricted names; 'all' = any import of the target. */
  names: string[] | 'all';
  allow: readonly string[];
}

const RESTRICTIONS: Restriction[] = [
  {
    id: 'path b: @gym/db',
    target: '@gym/db',
    names: 'all',
    allow: ['src/data-access/**', 'src/modules/auth/**', 'src/modules/authz/**', 'src/server.ts'],
  },
  {
    id: 'path d: @gym/db/client',
    target: '@gym/db/client',
    names: 'all',
    allow: ['src/server.ts'],
  },
  {
    id: 'path d: database package internals',
    target: '@prisma/client',
    names: 'all',
    allow: [],
  },
  {
    id: 'path d: database driver adapter',
    target: '@prisma/adapter-pg',
    names: 'all',
    allow: [],
  },
  {
    id: 'path c: authorize functions',
    target: '@gym/permissions',
    names: ['authorizeGym', 'authorizePlatform'],
    allow: ['src/modules/authz/**'],
  },
  {
    id: 'L-3a-3: markGuard',
    target: 'src/lib/route-access',
    names: ['markGuard'],
    allow: ['src/modules/auth/**', 'src/modules/authz/**'],
  },
  {
    id: 'access objects: guard factory',
    target: 'src/data-access/access',
    names: ['createGymAccessGuards'],
    allow: ['src/modules/authz/**'],
  },
];

function violations(facts: SourceFacts) {
  const found: string[] = [];
  for (const use of facts.imports) {
    if (use.target === '<dynamic>' || use.target === '<import-equals>') {
      found.push(`${use.file}:${use.line} non-literal or import-equals import`);
      continue;
    }
    if (/^@gym\/db\/(?!client$)/.test(use.target)) {
      found.push(`${use.file}:${use.line} deep import ${use.target}`);
    }
    for (const r of RESTRICTIONS) {
      if (use.target !== r.target || inZone(use.file, r.allow)) continue;
      const hit =
        r.names === 'all' ||
        use.names === 'all' ||
        use.names.some((n) => (r.names as string[]).includes(n));
      if (hit) found.push(`${use.file}:${use.line} ${r.id}`);
    }
  }
  for (const sql of facts.rawSql) {
    if (!inZone(sql.file, ['src/data-access/**', 'src/modules/auth/**', 'src/modules/authz/**'])) {
      found.push(`${sql.file}:${sql.line} raw SQL/transaction (${sql.name})`);
    }
  }
  for (const cast of facts.accessCasts) {
    if (!inZone(cast.file, ['src/data-access/**'])) {
      found.push(`${cast.file}:${cast.line} type assertion to GymAccess`);
    }
  }
  for (const d of facts.dbDecorations)
    found.push(`${d.file}:${d.line} database decorated on Fastify`);
  for (const c of facts.disableComments) {
    found.push(`${c.file}:${c.line} eslint-disable of a boundary rule: ${c.text}`);
  }
  return found;
}

describe('architecture: scoped data-access boundaries (M4)', () => {
  const files = listFiles(SRC);

  it('finds the source files', () => {
    expect(files.map(rel)).toEqual(
      expect.arrayContaining([
        'src/data-access/access.ts',
        'src/data-access/memberships.repository.ts',
        'src/modules/gyms/memberships.routes.ts',
        'src/server.ts',
      ]),
    );
  });

  it('src/ respects every boundary', () => {
    expect(violations(collect(files))).toEqual([]);
  });

  it('only server.ts creates the database client', () => {
    const facts = collect(files);
    const creators = facts.imports.filter((u) => u.target === '@gym/db/client').map((u) => u.file);
    expect(creators).toEqual(['src/server.ts']);
  });

  it('server.ts creates exactly one client, and it is the exclusive runtime client', () => {
    const file = join(SRC, 'server.ts');
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'createPrismaClient'
      ) {
        calls.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(calls).toHaveLength(1);
    const [options] = calls[0]!.arguments;
    const exclusive =
      options && ts.isObjectLiteralExpression(options)
        ? options.properties.find(
            (p): p is ts.PropertyAssignment =>
              ts.isPropertyAssignment(p) && p.name.getText(source) === 'exclusive',
          )
        : undefined;
    expect(exclusive?.initializer.kind).toBe(ts.SyntaxKind.TrueKeyword);
  });

  it('gym route modules receive repositories, not the database client', () => {
    const facts = collect(files);
    const gymModules = facts.imports.filter(
      (u) => u.file.startsWith('src/modules/gyms/') && u.target.startsWith('@gym/db'),
    );
    expect(gymModules).toEqual([]);
  });

  // The checker itself: each rule must catch a known-bad sample (otherwise a broken checker
  // would make the test above pass vacuously).
  describe('detects violations', () => {
    const check = (relPath: string, code: string) =>
      violations(collectSources([{ file: join(API_ROOT, relPath), text: code }]));

    it.each([
      ['src/modules/gyms/x.ts', "import { withTenantContext } from '@gym/db';", 'path b'],
      ['src/modules/gyms/x.ts', "import type { DatabaseClient } from '@gym/db';", 'path b'],
      ['src/modules/gyms/x.ts', "export { withActorContext } from '@gym/db';", 'path b'],
      ['src/modules/authz/x.ts', "import { createPrismaClient } from '@gym/db/client';", 'path d'],
      ['src/modules/gyms/x.ts', "import { PrismaClient } from '@prisma/client';", 'path d'],
      [
        'src/modules/gyms/x.ts',
        "import { x } from '@gym/db/src/generated/prisma/client';",
        'deep import',
      ],
      ['src/modules/gyms/x.ts', "import { authorizeGym } from '@gym/permissions';", 'path c'],
      ['src/modules/gyms/x.ts', "import * as p from '@gym/permissions';", 'path c'],
      ['src/modules/gyms/x.ts', "import { markGuard } from '../../lib/route-access';", 'L-3a-3'],
      ['src/data-access/x.ts', "import { markGuard } from '../lib/route-access';", 'L-3a-3'],
      [
        'src/modules/gyms/x.ts',
        "import { createGymAccessGuards } from '../../data-access/access';",
        'guard factory',
      ],
      ['src/modules/gyms/x.ts', "const m = await import('@gym/db');", 'path b'],
      ['src/modules/gyms/x.ts', 'const m = await import(name);', 'non-literal'],
      ['src/modules/gyms/x.ts', 'db.$queryRaw`SELECT 1`;', 'raw SQL'],
      ['src/modules/gyms/x.ts', "db['$transaction'](fn);", 'raw SQL'],
      ['src/modules/gyms/x.ts', 'const a = {} as GymAccess<"memberships">;', 'type assertion'],
      ['src/modules/gyms/x.ts', "app.decorate('db', db);", 'decorated'],
      [
        'src/modules/gyms/x.ts',
        '// eslint-disable-next-line @typescript-eslint/no-restricted-imports',
        'eslint-disable',
      ],
      ['src/modules/gyms/x.ts', '/* eslint-disable */', 'eslint-disable'],
    ])('%s: %s', (file, code, expected) => {
      const found = check(file, code);
      expect(found.join('\n')).toContain(expected);
    });

    it.each([
      ['src/data-access/x.ts', "import { withTenantContext } from '@gym/db';"],
      ['src/modules/authz/x.ts', "import { authorizeGym } from '@gym/permissions';"],
      ['src/modules/gyms/x.ts', "import { isGymRole } from '@gym/permissions';"],
      ['src/modules/gyms/x.ts', "import { accessFor } from '../../data-access/access';"],
      ['src/server.ts', "import { createPrismaClient } from '@gym/db/client';"],
    ])('allows %s: %s', (file, code) => {
      expect(check(file, code)).toEqual([]);
    });
  });
});
