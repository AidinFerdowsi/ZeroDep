import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { analyze } from '../src/analyze.js';
import { fixture, write, read } from './fixture.js';

test('reports the locked version, named uses, re-exports, scripts, and ambiguous loading', async (t) => {
  const root = fixture(t, 'is-odd', true);
  write(
    root,
    'app.ts',
    [
      "import { check as validate } from 'is-number';",
      'export { validate };',
      "export type Num = import('is-number/types').Value;",
      'function call(validate: () => number) { return validate(); }',
      'validate(2);',
      'export const dynamic = (name: string) => import(name);',
      "export const local = (name: string) => import('./' + name);"
    ].join('\n')
  );
  write(root, 'app.mjs', "export * from 'is-number/sub';");
  write(root, 'build.config.cjs', "module.exports = { plugins: ['is-number'] };");
  write(root, 'tsconfig.json', '{"compilerOptions":{"types":["is-number"]}}');
  const manifest = JSON.parse(read(root, 'package.json'));
  manifest.scripts = { demo: 'node -e "require(\'is-number\')"' };
  write(root, 'package.json', JSON.stringify(manifest, null, 2));
  const report = await analyze(root, 'is-number');
  assert.equal(report.version, '6.0.0');
  assert.equal(report.removableLockLocations, 0, 'the second runtime package also needs is-number');
  for (const kind of [
    'call',
    'imported member',
    'public export',
    'configuration',
    'npm script',
    'type import'
  ]) {
    assert.ok(
      report.references.some((r) => r.kind === kind),
      kind
    );
  }
  assert.ok(
    report.references.some((r) => r.file === 'index.js' && r.kind === 'call' && r.detail === 'isNumber')
  );
  assert.ok(!report.references.some((r) => r.file === 'app.ts' && r.line === 4));
  assert.deepEqual(
    report.uncertainties.map((r) => r.line),
    [6]
  );
  const scan = await analyze(root);
  assert.equal(scan.packages.length, 2);
  assert.equal(scan.packages.find((p) => p.name === 'is-number').referenceCount, report.references.length);
  await assert.rejects(analyze(root, 'other'), /direct runtime dependency/);
});

test('require aliases and literal dynamic imports are static while a shadowed require is local', async (t) => {
  const root = fixture(t);
  write(
    root,
    'forms.cts',
    [
      "import check = require('is-number');",
      "const { value: v } = require('is-number/sub');",
      'v(); check(1);',
      "const load = () => import('is-number');",
      "function shadow(require: (s: string) => unknown) { return require('is-number'); }"
    ].join('\n')
  );
  const result = await analyze(root, 'is-number');
  assert.ok(result.references.some((r) => r.file === 'forms.cts' && r.line === 3 && r.detail === 'value'));
  assert.ok(result.references.some((r) => r.kind === 'dynamic import' && r.line === 4));
  assert.ok(!result.references.some((r) => r.file === 'forms.cts' && r.line === 5));
});

test('supports older npm locks and reports unsupported workspaces explicitly', async (t) => {
  const root = fixture(t);
  const lock = JSON.parse(read(root, 'package-lock.json'));
  write(
    root,
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 1,
      dependencies: { 'is-number': lock.packages['node_modules/is-number'] }
    })
  );
  assert.equal((await analyze(root, 'is-number')).version, '6.0.0');
  write(root, 'package.json', '{"workspaces":["packages/*"]}');
  await assert.rejects(analyze(root), /single-package/);
  fs.rmSync(path.join(root, 'package-lock.json'));
  write(root, 'package.json', '{}');
  await assert.rejects(analyze(root), /lockfile/);
});

test('uses shrinkwrap over the lockfile and installed tree for aliases, nested copies and links', async (t) => {
  const root = fixture(t);
  const manifest = {
    name: 'consumer',
    version: '1.0.0',
    dependencies: { '@scope/alias': 'npm:real@1.0.0', helper: '1.0.0', linked: 'file:local' }
  };
  const packages = {
    '': manifest,
    'node_modules/@scope/alias': { name: 'real', version: '1.0.0', dependencies: { helper: '2.0.0' } },
    'node_modules/@scope/alias/node_modules/helper': { version: '2.0.0' },
    'node_modules/helper': { version: '1.0.0' },
    'node_modules/linked': { link: true, resolved: 'local' },
    local: { name: 'linked', version: '3.0.0' }
  };
  write(root, 'package.json', JSON.stringify(manifest));
  write(root, 'npm-shrinkwrap.json', JSON.stringify({ lockfileVersion: 3, packages }));
  write(root, 'node_modules/helper/package.json', '{"name":"helper","version":"9.0.0"}');
  const report = await analyze(root);
  assert.equal(report.lockfile, 'npm-shrinkwrap.json');
  const byName = Object.fromEntries(report.packages.map((p) => [p.name, p]));
  assert.equal(byName['@scope/alias'].version, '1.0.0');
  assert.equal(byName['@scope/alias'].removableLockLocations, 2);
  assert.equal(byName.helper.version, '1.0.0');
  assert.equal(byName.helper.removableLockLocations, 1);
  assert.equal(byName.linked.version, '3.0.0');
});

test('finds ESM createRequire loaders, exposed values, and npm binary names', async (t) => {
  const root = fixture(t);
  write(
    root,
    'loader.mjs',
    [
      "import { createRequire as factory } from 'node:module';",
      'const load = factory(import.meta.url);',
      "export const check = load('is-number');",
      "load.resolve('is-number/deep');",
      "const pkg = 'is-' + 'number';",
      'load(pkg);',
      "const other = './local-file';",
      'load(other);'
    ].join('\n')
  );
  const lock = JSON.parse(read(root, 'package-lock.json'));
  lock.packages['node_modules/is-number'].bin = { 'numeric-check': 'cli.js' };
  write(root, 'package-lock.json', JSON.stringify(lock));
  const pkg = JSON.parse(read(root, 'package.json'));
  pkg.scripts = { demo: 'numeric-check input' };
  write(root, 'package.json', JSON.stringify(pkg));
  const result = await analyze(root, 'is-number');
  assert.ok(
    result.references.some((r) => r.file === 'loader.mjs' && r.kind === 'public export' && r.line === 3)
  );
  assert.ok(result.references.some((r) => r.file === 'loader.mjs' && r.line === 4));
  assert.ok(result.references.some((r) => r.file === 'loader.mjs' && r.line === 6));
  assert.equal(result.uncertainties.length, 0);
  assert.ok(result.references.some((r) => r.kind === 'npm script' && r.detail.includes('numeric-check')));
});

test('resolves conditional imports and known prefixes without implicating unrelated packages', async (t) => {
  const root = fixture(t, 'is-odd', true);
  write(
    root,
    'choices.ts',
    [
      "const kind = enabled ? 'number' : 'odd';",
      'const load = () => import(`is-${kind}`);',
      "const local = ('./handlers/' as const);",
      'const handler = (key: string) => import(local + key);',
      "const lib = enabled ? 'is-number' : 'to-regex-range';",
      'const check = require(lib);',
      'check(42);',
      "const prefix = enabled ? 'is-' : './';",
      'const plugin = (id: string) => import(`${prefix}${id}`);',
      "const fallback = () => import(enabled ? './fallback' : 'is-number/deep');"
    ].join('\n')
  );
  const number = await analyze(root, 'is-number');
  const range = await analyze(root, 'to-regex-range');
  const lines = (report) =>
    report.references
      .filter((r) => r.file === 'choices.ts')
      .map((r) => r.line)
      .sort((a, b) => a - b);
  assert.deepEqual(lines(number), [2, 6, 7, 10]);
  assert.deepEqual(lines(range), [6, 7]);
  assert.deepEqual(
    number.uncertainties.map((r) => r.line),
    [9]
  );
  assert.deepEqual(range.uncertainties, []);
  const { packages } = await analyze(root);
  for (const report of [number, range])
    assert.equal(packages.find((p) => p.name === report.name).referenceCount, report.referenceCount);
});

test('distinguishes local paths and private loader calls from configurable view engines', async (t) => {
  const root = fixture(t);
  write(
    root,
    'routes.cjs',
    [
      "var path = require('node:path');",
      "var dir = path.join(__dirname, '..', 'controllers');",
      'exports.boot = function (name) { var file = path.join(dir, name); return require(file); };',
      'function format(path) { return require(path); }',
      "format('./users');",
      'function View(ext) { var mod = ext.slice(1); return require(mod).__express; }',
      'module.exports.View = View;'
    ].join('\n')
  );
  const report = await analyze(root, 'is-number');
  assert.deepEqual(report.uncertainties, [{ file: 'routes.cjs', line: 6, detail: 'require(mod)' }]);
});

test('resolves all caller choices and reports package paths constructed with node:path', async (t) => {
  const root = fixture(t, 'is-odd', true);
  write(
    root,
    'loaders.mjs',
    [
      "import path from 'node:path';",
      'function load(name) { return import(name); }',
      "load('./local'); load('is-number'); load('to-regex-range/extra');",
      "const root = '/project/node_modules';",
      "import(path.join(root, 'is-number', 'sub'));",
      'export const plugin = name => import(path.join(root, name));',
      "let pkg = 'is-number'; import(pkg);"
    ].join('\n')
  );
  for (const [name, expected] of [
    ['is-number', [2, 5, 7]],
    ['to-regex-range', [2]]
  ]) {
    const report = await analyze(root, name);
    assert.deepEqual(report.references.filter((r) => r.file === 'loaders.mjs').map((r) => r.line), expected);
    assert.deepEqual(report.uncertainties.map((r) => r.line), [6]);
  }
});

test('keeps package paths visible through normalization and partially known joins', async (t) => {
  const root = fixture(t);
  write(
    root,
    'join.cjs',
    [
      "const path = require('path');",
      "require(path.join('./is-number'));",
      "require(path.join(__dirname, 'node_modules', 'is-number'));",
      "require(path.join('./' + userInput));",
      "require(path.join(__dirname, 'node_modules/' + userInput));",
      "require(path.join(__dirname, userInput, 'node_modules', 'is-number'));"
    ].join('\n')
  );
  const report = await analyze(root, 'is-number');
  assert.deepEqual(report.references.filter((r) => r.file === 'join.cjs').map((r) => r.line), [2, 3]);
  assert.deepEqual(report.uncertainties.map((r) => r.line), [4, 5, 6]);
});

test('keeps escaped loaders, changed inputs, and lookalike path helpers unresolved', async (t) => {
  const root = fixture(t);
  write(
    root,
    'dynamic.cjs',
    [
      "function exposed(id) { return require(id); } exposed('./a'); module.exports = { exposed };",
      "function mixed(id) { return import(id); } mixed('is-number'); mixed(process.env.PKG);",
      "function changed(id) { id = process.env.PKG; return require(id); } changed('./a');",
      "let local = './a'; ({ local } = options); require.resolve(local);",
      "function fake(path) { return require(path.join(__dirname, 'file')); }",
      "const path = require('path');",
      "exports.shadow = function (__dirname) { return require(path.join(__dirname, 'file')); };",
      'function rest(id) { return import(id); } rest(...names);',
      "function alias(id) { return require(id); } alias('is-number'); register(alias);",
      "const patched = require('node:path'); patched.join = customJoin;",
      "require(patched.join(__dirname, 'file'));"
    ].join('\n')
  );
  const result = await analyze(root, 'is-number');
  assert.deepEqual(result.uncertainties.map((r) => r.line), [1, 2, 3, 4, 5, 7, 8, 9, 11]);
  assert.deepEqual(result.references.filter((r) => r.file === 'dynamic.cjs').map((r) => r.line), [2, 9]);
});

test('keeps unknown branches and cyclic constants visible alongside concrete imports', async (t) => {
  const root = fixture(t);
  write(
    root,
    'unknown.mjs',
    [
      "export const load = (name) => import(name ? name : 'is-number');",
      'const cycle = cycle;',
      'import(cycle);'
    ].join('\n')
  );
  const result = await analyze(root, 'is-number');
  assert.ok(result.references.some((r) => r.file === 'unknown.mjs' && r.line === 1));
  assert.deepEqual(
    result.uncertainties.map((r) => r.line),
    [1, 3]
  );
});

test('distinguishes local loaders, comments, and printed messages from executable package usage', async (t) => {
  const root = fixture(t);
  write(
    root,
    'local.mjs',
    [
      "import require from './custom-loader.js';",
      "require('is-number');",
      "function viaModule(module) { module.require('is-number'); }",
      "function viaBinding({require}) { require.resolve('is-number'); }",
      "module.require('is-number');"
    ].join('\n')
  );
  write(
    root,
    'app.config.js',
    [
      "import check from 'is-number';",
      "export const title = 'Removing is-number';",
      "loadPlugin('is-number');",
      "execSync('node --require is-number app.cjs');"
    ].join('\n')
  );
  write(root, 'plugins.yml', '# is-number was removed\nplugins:\n  - is-number\n');
  const pkg = JSON.parse(read(root, 'package.json'));
  pkg.scripts = { demo: "echo 'Removed is-number'", run: 'node --require is-number app.cjs' };
  write(root, 'package.json', JSON.stringify(pkg, null, 2));
  const result = await analyze(root, 'is-number');
  const refs = (file) => result.references.filter((r) => r.file === file);
  assert.deepEqual(
    refs('local.mjs').map((r) => r.line),
    [5]
  );
  assert.deepEqual(
    refs('plugins.yml').map((r) => r.line),
    [3]
  );
  assert.deepEqual(
    refs('app.config.js').map((r) => r.line),
    [1, 3, 4]
  );
  assert.deepEqual(
    refs('package.json').map((r) => r.detail),
    ['node --require is-number app.cjs']
  );
});
