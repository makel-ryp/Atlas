// Railway is given only the sim/ folder. Every source file under sim/ (.ts, .mts, .cts, .tsx, .mjs, .cjs, .js, .jsx; tests included) must import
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

/**
 * Every module name a source text imports, how many name their module by an expression, how often createRequire is named, and how
 * often `require` is used in any way but a direct call with one literal string (`requireOther`).
 */
function specifiersOf(text: string, fileName = 'x.ts'): { names: string[]; opaque: number; createRequire: number; risky: string[]; requireOther: number } {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true);
  const names: string[] = [];
  let opaque = 0;
  let createRequire = 0;
  let requireOther = 0;
  const risky: string[] = [];
  const isLiteral = (e: ts.Node): e is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e);
  const visit = (n: ts.Node): void => {
    // createRequire gives a require that is not spelled `require`, so the walk could not see what it loads
    if (ts.isIdentifier(n) && n.text === 'createRequire') createRequire++;
    else if (ts.isStringLiteral(n) && n.text === 'createRequire') createRequire++;
    // other ways to load a module that the walk cannot see: the loader's own entry points, and a key made at run time on the objects that hold them
    if ((ts.isIdentifier(n) || isLiteral(n)) && (n.text === 'getBuiltinModule' || n.text === '_load')) risky.push(n.text);
    // THE RULE for `require`: the one use the walk can read is a direct call with one literal string, `require('name')`. Any other
    // use hands the loader on or calls it another way ((0, require)(...), require.call, require.apply, const r = require, [require],
    // { require }, f(require), x.require, x['require'], require.resolve, a second argument), so what it loads cannot be seen.
    if (ts.isIdentifier(n) && n.text === 'require') {
      const p = n.parent;
      const direct = p !== undefined && ts.isCallExpression(p) && p.expression === n && p.arguments.length === 1 && isLiteral(p.arguments[0]!);
      if (!direct) requireOther++;
    }
    if (ts.isElementAccessExpression(n) && isLiteral(n.argumentExpression) && n.argumentExpression.text === 'require') requireOther++;
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'module' && n.name.text === 'require') risky.push('module.require');
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const obj = n.expression.text;
      if (obj === 'module' && isLiteral(n.argumentExpression) && n.argumentExpression.text === 'require') risky.push('module.require');
      if (['process', 'module', 'globalThis', 'global'].includes(obj) && !isLiteral(n.argumentExpression)) risky.push(`a computed key on ${obj}`);
    }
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
  return { names, opaque, createRequire, risky, requireOther };
}

/** What is wrong with one file's imports; empty when it is fine. */
function problemsIn(text: string, fileDir: string, root: string, listed: Set<string>, runtime = false, fileName = 'x.ts'): string[] {
  const out: string[] = [];
  const { names, opaque, createRequire, risky, requireOther } = specifiersOf(text, fileName);
  if (runtime && createRequire > 0) out.push('createRequire is not allowed in source that runs: it loads packages the walk cannot see');
  if (runtime) {
    for (const r of new Set(risky)) out.push(`${r} is not allowed in source that runs: it loads modules the walk cannot see`);
    if (requireOther > 0) out.push(`require is not allowed in source that runs other than as a direct call with one literal string (${requireOther} use(s)): it loads modules the walk cannot see`);
    if (names.some((n) => n === 'module' || n === 'node:module')) out.push('node:module is not allowed in source that runs: it loads modules the walk cannot see');
  }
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

const SOURCE_EXT = ['.ts', '.mts', '.cts', '.tsx', '.mjs', '.cjs', '.js', '.jsx'];

function tsFiles(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) tsFiles(p, acc);
    else if (SOURCE_EXT.some((x) => e.name.endsWith(x))) acc.push(p);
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
    if (isRuntime(rel) && /\.[tj]sx$/.test(rel)) bad.push(`${rel}: a .tsx or .jsx file is not allowed in source that runs`);
    const own = f.startsWith(dbTestRoot + sep) ? listedInDbTest : isRuntime(rel) ? dependencies : listed;
    for (const p of problemsIn(readFileSync(f, 'utf8'), dirname(f), root, own, own === dependencies, f)) bad.push(`${rel}: ${p}`);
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

test('A5a. the walk also reads .mts, .cts, .mjs, .cjs and .js: in the folders of source that runs a development package is refused in each, in tests it is allowed', () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
  try {
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
    for (const ext of ['.mts', '.cts', '.mjs', '.cjs', '.js']) {
      const body = ext === '.cjs' || ext === '.js' ? `const t = require('typescript');\n` : `import ts from 'typescript';\n`;
      const ok = ext === '.cjs' || ext === '.js' ? `const p = require('pg');\n` : `import pg from 'pg';\n`;
      put(`hub/test/dev${ext}`, body); // tests may use development packages
      put(`hub/src/fine${ext}`, ok);
      assert.deepEqual(checkTree(root), [], ext);
      for (const dir of RUNTIME_DIRS) {
        put(`${dir}/dev${ext}`, body);
        assert.deepEqual(checkTree(root), [`${dir}/dev${ext}: typescript is not listed in sim/package.json`], `${dir}/dev${ext}`);
        rmSync(join(root, dir, `dev${ext}`));
      }
      rmSync(join(root, 'hub/test', `dev${ext}`));
      rmSync(join(root, 'hub/src', `fine${ext}`));
    }
    assert.deepEqual(checkTree(root), []);
    // a file that is not source is not read
    put('hub/src/notes.md', `import ts from 'typescript';\n`);
    assert.deepEqual(checkTree(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A5b. createRequire is refused in the folders of source that runs, in every spelling, and allowed in tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
  try {
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
    const spellings = [
      `import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nr('typescript');\n`,
      `import { createRequire as cr0 } from 'node:module';\nconst r = cr0(import.meta.url);\nr('typescript');\n`,
      `import * as m from 'node:module';\nconst r = m.createRequire(import.meta.url);\n`,
      `import m from 'node:module';\nconst r = m['createRequire'](import.meta.url);\n`,
    ];
    for (const ext of ['.ts', '.mjs', '.mts']) {
      spellings.forEach((text, i) => {
        put('hub/test/uses' + ext, text); // tests may do it
        assert.deepEqual(checkTree(root), [], `a test, spelling ${i}${ext}`);
        rmSync(join(root, 'hub/test', 'uses' + ext));
        for (const dir of RUNTIME_DIRS) {
          put(`${dir}/uses${ext}`, text);
          const bad = checkTree(root);
          assert.ok(bad.length >= 1 && bad.every((b) => b.startsWith(`${dir}/uses${ext}: `)), `${dir} spelling ${i}${ext}: ${JSON.stringify(bad)}`);
          assert.ok(bad.some((b) => b.includes('createRequire is not allowed')), `${dir} spelling ${i}${ext}: ${JSON.stringify(bad)}`);
          rmSync(join(root, dir, `uses${ext}`));
        }
      });
    }
    assert.deepEqual(checkTree(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A5c. the real walk collects the .mjs files of sim/ and finds no createRequire in the source that runs', () => {
  const rels = tsFiles(simRoot).map((f) => relative(simRoot, f).split(sep).join('/'));
  for (const known of ['run-tests.mjs', 'db-test/run.mjs', 'hub/test/lock-child.mjs']) assert.ok(rels.includes(known), `${known} is walked`);
  for (const rel of rels.filter(isRuntime)) assert.equal(specifiersOf(readFileSync(join(simRoot, rel), 'utf8'), rel).createRequire, 0, rel);
});

/** The ways round the walk that the third review found, each as the text of a file. */
const ROUND_THE_WALK: Array<[string, string, string]> = [
  ['createRequire by a computed key', '.mjs', `import * as m from 'node:module';\nconst r = m[['create', 'Req' + 'uire'].join('')](import.meta.url);\nr('typescript');\n`],
  ['Module._load', '.ts', `import { Module } from 'node:module';\n(Module as any)._load('typescript');\n`],
  ['process.getBuiltinModule', '.mjs', `const M = process.getBuiltinModule('node:module');\nM.Module._load('typescript');\n`],
  ['process.getBuiltinModule by a computed key', '.mjs', `const M = process['getBuiltin' + 'Module']('node:module');\n`],
  ['getBuiltinModule as a string key', '.mjs', `const M = process['getBuiltinModule']('node:module');\n`],
  ['module.require in a .cjs', '.cjs', `module.exports = module.require('typescript');\n`],
  ['module["require"] in a .cjs', '.cjs', `module.exports = module['require']('typescript');\n`],
  ['require of module in a .cjs', '.cjs', `const { createRequire } = require('module');\n`],
];

for (const [label, ext, text] of ROUND_THE_WALK) {
  test(`A5d. the walk refuses it in the folders of source that runs, and allows it in tests: ${label}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
    try {
      const put = (rel: string, body: string): void => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), body);
      };
      put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
      put('hub/test/uses' + ext, text);
      assert.deepEqual(checkTree(root), [], 'a test may');
      rmSync(join(root, 'hub/test', 'uses' + ext));
      for (const dir of RUNTIME_DIRS) {
        put(`${dir}/uses${ext}`, text);
        const bad = checkTree(root);
        assert.ok(bad.length >= 1 && bad.every((b) => b.startsWith(`${dir}/uses${ext}: `)), `${dir}: ${JSON.stringify(bad)}`);
        rmSync(join(root, dir, `uses${ext}`));
      }
      assert.deepEqual(checkTree(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('A5e. the walk reads .tsx and .jsx files, refuses them in the folders of source that runs, and checks their imports elsewhere', () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
  try {
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
    for (const ext of ['.tsx', '.jsx']) {
      put('hub/test/view' + ext, `import ts from 'typescript';\nexport const x = <div />;\n`); // a test may use a development package
      assert.deepEqual(checkTree(root), [], `a test file ${ext}`);
      put('hub/test/bad' + ext, `import u from 'undici';\n`); // but its imports are read
      assert.equal(checkTree(root).length, 1, `an unlisted package in a test ${ext}`);
      rmSync(join(root, 'hub/test', 'bad' + ext));
      rmSync(join(root, 'hub/test', 'view' + ext));
      for (const dir of RUNTIME_DIRS) {
        put(`${dir}/view${ext}`, `import pg from 'pg';\nexport const x = 1;\n`);
        const bad = checkTree(root);
        assert.equal(bad.length, 1, `${dir}/view${ext}: ${JSON.stringify(bad)}`);
        assert.ok(bad[0]!.startsWith(`${dir}/view${ext}: `) && /\.tsx|\.jsx|jsx/i.test(bad[0]!), bad[0]);
        rmSync(join(root, dir, `view${ext}`));
      }
    }
    assert.deepEqual(checkTree(root), []);
    // the real tree holds none
    assert.deepEqual(tsFiles(simRoot).filter((f) => /\.[tj]sx$/.test(f)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * F3-r4: `require` used in any way but a direct call with one literal string, in source that runs. The review's two spellings, and
 * more of the same kind: each hands `require` on, or calls it some other way, so the walk cannot see what it loads.
 */
const REQUIRE_OTHER_WAYS: Array<[string, string]> = [
  ['(0, require)(...)', `module.exports = (0, require)('typescript');\n`],
  ['require.call(...)', `module.exports = require.call(null, 'typescript');\n`],
  ['require.apply(...)', `module.exports = require.apply(null, ['typescript']);\n`],
  ['const r = require', `const r = require;\nmodule.exports = r('typescript');\n`],
  ['require in an array', `module.exports = [require][0]('typescript');\n`],
  ['require handed to a function', `const load = (f, n) => f(n);\nmodule.exports = load(require, 'typescript');\n`],
  ['require in an object, shorthand', `const o = { require };\nmodule.exports = o.require('typescript');\n`],
  ['require by a literal key on globalThis', `module.exports = globalThis['require']('typescript');\n`],
  ['require.resolve', `module.exports = require.resolve('typescript');\n`],
  ['require with a second argument', `module.exports = require('typescript', 'x');\n`],
];

for (const [label, text] of REQUIRE_OTHER_WAYS) {
  test(`F3. require used other than as a direct call with one literal string is refused in the folders of source that runs, and allowed in tests: ${label}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
    try {
      const put = (rel: string, body: string): void => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), body);
      };
      put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
      put('hub/test/uses.cjs', text);
      assert.deepEqual(checkTree(root), [], 'a test may');
      rmSync(join(root, 'hub/test', 'uses.cjs'));
      for (const dir of RUNTIME_DIRS) {
        for (const ext of ['.cjs', '.js', '.ts']) {
          put(`${dir}/uses${ext}`, text);
          const bad = checkTree(root);
          assert.ok(bad.length >= 1 && bad.every((b) => b.startsWith(`${dir}/uses${ext}: `)), `${dir}/uses${ext}: ${JSON.stringify(bad)}`);
          assert.ok(bad.some((b) => b.includes('require is not allowed in source that runs other than as a direct call with one literal string')), `${dir}/uses${ext}: ${JSON.stringify(bad)}`);
          rmSync(join(root, dir, `uses${ext}`));
        }
      }
      assert.deepEqual(checkTree(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('F3. a direct call of require with one literal string of a dependency stays allowed in source that runs; one of a development package is refused for that reason alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-imports-'));
  try {
    const put = (rel: string, body: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    };
    put('package.json', JSON.stringify({ dependencies: { pg: '1' }, devDependencies: { typescript: '1' } }));
    for (const dir of RUNTIME_DIRS) {
      put(`${dir}/ok.cjs`, "const pg = require('pg');\nconst fs = require(`node:fs`);\n");
      assert.deepEqual(checkTree(root), [], dir);
      put(`${dir}/dev.cjs`, "const t = require('typescript');\n");
      assert.deepEqual(checkTree(root), [`${dir}/dev.cjs: typescript is not listed in sim/package.json`], dir);
      rmSync(join(root, dir, 'ok.cjs'));
      rmSync(join(root, dir, 'dev.cjs'));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
