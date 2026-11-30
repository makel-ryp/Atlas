// Railway is given only the sim/ folder. Every .ts file under sim/ (tests included) must import
// nothing that lives outside it, and no package that sim/package.json does not list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinModules } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const readPkg = (file: string): Pkg => JSON.parse(readFileSync(file, 'utf8')) as Pkg;
const namesIn = (file: string): string[] => {
  const p = readPkg(file);
  return [...Object.keys(p.dependencies ?? {}), ...Object.keys(p.devDependencies ?? {})];
};

/**
 * The source that runs on the server and on a bay PC: only what `dependencies` lists may be imported there, because an
 * install made without development packages (npm ci --omit=dev) does not hold the others. Everything else under sim/
 * (tests, and the tools of sim/db-test) may also use `devDependencies`.
 */
const RUNTIME_DIRS = ['hub/src', 'core/src', 'cli', 'collector/src'];

function isRuntime(rel: string): boolean {
  return RUNTIME_DIRS.some((d) => rel === d || rel.startsWith(d + '/'));
}

/** Every problem in every .ts file under a sim/-shaped folder, as "path: what". */
function checkTree(root: string): string[] {
  const dependencies = new Set(Object.keys(readPkg(join(root, 'package.json')).dependencies ?? {}));
  const listed = new Set(namesIn(join(root, 'package.json')));
  // sim/db-test is a small package of its own: its files may also use what it lists (the test database).
  const dbTestRoot = join(root, 'db-test');
  const listedInDbTest = new Set([...listed, ...(existsSync(join(dbTestRoot, 'package.json')) ? namesIn(join(dbTestRoot, 'package.json')) : [])]);
  const bad: string[] = [];
  for (const f of tsFiles(root)) {
    const rel = relative(root, f).split(sep).join('/');
    const own = f.startsWith(dbTestRoot + sep) ? listedInDbTest : isRuntime(rel) ? dependencies : listed;
    for (const p of problemsIn(readFileSync(f, 'utf8'), dirname(f), root, own)) bad.push(`${rel}: ${p}`);
  }
  return bad;
}

const listed = new Set(namesIn(join(simRoot, 'package.json')));
const dependenciesOnly = new Set(Object.keys(readPkg(join(simRoot, 'package.json')).dependencies ?? {}));

test('every .ts file under sim/ imports only sim/ and packages sim/package.json lists, and the source that runs only its dependencies', () => {
  const files = tsFiles(simRoot);
  assert.ok(files.length > 40, `collected only ${files.length} files`);
  assert.ok(listed.has('pg') && listed.has('tsx') && listed.has('typescript'), 'package.json lists what it should');
  assert.ok(dependenciesOnly.has('pg') && !dependenciesOnly.has('typescript'), 'typescript is a development package here');
  assert.ok(!listed.has('embedded-postgres') && namesIn(join(simRoot, 'db-test', 'package.json')).includes('embedded-postgres'), 'the test database is listed only by sim/db-test');
  assert.ok(RUNTIME_DIRS.every((d) => files.some((f) => relative(simRoot, f).split(sep).join('/').startsWith(d + '/'))), 'every runtime folder holds files');
  assert.deepEqual(checkTree(simRoot), []);
});

test('the guard bites for runtime source: a development package is refused in hub/src, core/src, cli and collector/src, and allowed in tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
  try {
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
    put('db-test/package.json', JSON.stringify({ devDependencies: { 'embedded-postgres': '1' } }));
    // allowed: a dependency in runtime source; a development package in tests; the test database in db-test
    put('hub/src/ok.ts', `import pg from 'pg';
import fs from 'node:fs';
`);
    put('hub/test/ok.ts', `import ts from 'typescript';
`);
    put('core/test/ok.ts', `import ts from 'typescript';
`);
    put('db-test/ok.ts', `import ts from 'typescript';
import e from 'embedded-postgres';
`);
    assert.deepEqual(checkTree(root), []);
    for (const dir of RUNTIME_DIRS) {
      put(`${dir}/dev.ts`, `import ts from 'typescript';
`);
      assert.deepEqual(checkTree(root), [`${dir}/dev.ts: typescript is not listed in sim/package.json`], dir);
      rmSync(join(root, dir, 'dev.ts'));
      // a dynamic import and an export-from are caught the same way
      put(`${dir}/dyn.ts`, `const m = await import('typescript');
`);
      assert.equal(checkTree(root).length, 1, `${dir} dynamic`);
      rmSync(join(root, dir, 'dyn.ts'));
    }
    assert.deepEqual(checkTree(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
