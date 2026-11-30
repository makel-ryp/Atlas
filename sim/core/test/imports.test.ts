// Railway is given only the sim/ folder. Every .ts file under sim/ (tests included) must import
// nothing that lives outside it, and no package that sim/package.json does not list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinModules } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const simRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function packageName(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/** Every module name a source text imports, and how many name their module by an expression. */
function specifiersOf(text: string): { names: string[]; opaque: number } {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.ES2022, true);
  const names: string[] = [];
  let opaque = 0;
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      names.push(n.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      const e = n.moduleReference.expression;
      if (ts.isStringLiteral(e)) names.push(e.text); else opaque++;
    } else if (ts.isImportTypeNode(n)) {
      const l = n.argument;
      if (ts.isLiteralTypeNode(l) && ts.isStringLiteral(l.literal)) names.push(l.literal.text); else opaque++;
    } else if (ts.isCallExpression(n)) {
      const isImport = n.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      if (isImport || isRequire) {
        const a = n.arguments[0];
        if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) names.push(a.text); else opaque++;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { names, opaque };
}

/** What is wrong with one file's imports; empty when it is fine. */
function problemsIn(text: string, fileDir: string, root: string, listed: Set<string>): string[] {
  const out: string[] = [];
  const { names, opaque } = specifiersOf(text);
  if (opaque > 0) out.push(`${opaque} import(s) name their module by an expression, which cannot be checked`);
  for (const spec of names) {
    if (spec.startsWith('.') || isAbsolute(spec)) {
      const rel = relative(root, resolve(fileDir, spec));
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) out.push(`${spec} leaves sim/`);
    } else if (spec.startsWith('node:')) {
      if (!builtinModules.includes(spec.slice(5)) && !['test', 'sqlite', 'sea'].includes(spec.slice(5))) out.push(`${spec} is not a Node module`);
    } else if (builtinModules.includes(spec)) {
      // a bare Node built-in
    } else if (!listed.has(packageName(spec))) {
      out.push(`${spec} is not listed in sim/package.json`);
    }
  }
  return out;
}

function tsFiles(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) tsFiles(p, acc);
    else if (e.name.endsWith('.ts')) acc.push(p);
  }
  return acc;
}

type Pkg = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const namesIn = (file: string): string[] => {
  const p = JSON.parse(readFileSync(file, 'utf8')) as Pkg;
  return [...Object.keys(p.dependencies ?? {}), ...Object.keys(p.devDependencies ?? {})];
};
const listed = new Set(namesIn(join(simRoot, 'package.json')));
// sim/db-test is a small package of its own: its files may also use what it lists (the test database).
const dbTestRoot = join(simRoot, 'db-test');
const listedInDbTest = new Set([...listed, ...namesIn(join(dbTestRoot, 'package.json'))]);

test('every .ts file under sim/ imports only sim/ and packages sim/package.json lists', () => {
  const files = tsFiles(simRoot);
  assert.ok(files.length > 40, `collected only ${files.length} files`);
  assert.ok(listed.has('pg') && listed.has('tsx') && listed.has('typescript'), 'package.json lists what it should');
  assert.ok(!listed.has('embedded-postgres') && listedInDbTest.has('embedded-postgres'), 'the test database is listed only by sim/db-test');
  const bad: string[] = [];
  for (const f of files) {
    const own = f.startsWith(dbTestRoot + sep) ? listedInDbTest : listed;
    for (const p of problemsIn(readFileSync(f, 'utf8'), dirname(f), simRoot, own)) {
      bad.push(`${relative(simRoot, f).split(sep).join('/')}: ${p}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the guard bites: an escaping path, an unlisted package and a computed import are each found', () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
  try {
    const sub = join(root, 'a');
    mkdirSync(sub);
    const ok = new Set(['pg']);
    assert.deepEqual(problemsIn(`import pg from 'pg';\nimport { x } from './y.js';\nimport fs from 'node:fs';\nimport p from 'path';\nimport z from '../z.ts';`, sub, root, ok), []);
    assert.equal(problemsIn(`import x from '../../server/db.ts';`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`import x from '../..';`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`export * from '../../up.ts';`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`import x from 'undici';`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`import x from '@scope/pkg/deep';`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`const m = await import('undici');`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`const m = await import(name);`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`type T = import('undici').X;`, sub, root, ok).length, 1);
    assert.equal(problemsIn(`import x from 'node:nonsense';`, sub, root, ok).length, 1);
    // a package only db-test lists is refused for a file of sim/ proper
    assert.equal(problemsIn(`import x from 'embedded-postgres';`, sub, root, ok).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
