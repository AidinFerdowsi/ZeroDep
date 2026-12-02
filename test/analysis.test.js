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
