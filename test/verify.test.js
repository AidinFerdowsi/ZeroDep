import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepare } from '../src/worktree.js';
import { verify } from '../src/verify.js';
import {
  fixture,
  focused,
  numericHelper,
  oddTest,
  rangeTest,
  read,
  replace,
  uninstall,
  write
} from './fixture.js';

function session(t, root) {
  const result = prepare(root);
  t.after(() => fs.rmSync(result.session, { recursive: true, force: true }));
  return result;
}

test('replays 27 caller cases, runs project checks and applies only the verified local patch', async (t) => {
  const root = fixture(t);
  const pkg = JSON.parse(read(root, 'package.json'));
  write(root, 'build.cjs', "require('fs').writeFileSync('build-output', 'done');");
  pkg.scripts = {
    build: 'node build.cjs',
    typecheck: 'node --check index.js',
    test: 'node --check index.js'
  };
  write(root, 'package.json', JSON.stringify(pkg, null, 2));
  write(root, 'notes.txt', 'uncommitted notes');
  const { baseline, candidate } = session(t, root);
  write(root, 'notes.txt', 'concurrent unrelated edit');
  write(candidate, focused, oddTest);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  const report = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
  assert.equal(report.status, 'verified', JSON.stringify(report));
  assert.equal(report.applied, true);
  assert.equal(report.dependencies.basis, 'installed');
  assert.equal(report.dependencies.locationsBefore - report.dependencies.locationsAfter, 1);
  assert.equal(report.checks.length, 10);
  assert.deepEqual(report.dependencies.versionsRemoved, ['is-number@6.0.0']);
  assert.ok(report.changes.some((f) => f.file === focused && f.added > 0));
  assert.equal(read(root, 'notes.txt'), 'concurrent unrelated edit');
  assert.equal(read(root, focused), oddTest);
  assert.equal(read(root, 'index.js'), read(candidate, 'index.js'));
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(candidate, 'build-output')), false);
  assert.ok(!JSON.parse(read(root, 'package.json')).dependencies?.['is-number']);
});

test('rejects the naive range substitution and verifies a local helper with the same frozen caller test', async (t) => {
  const root = fixture(t, 'to-regex-range', true);
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  write(candidate, focused, rangeTest);
  uninstall(candidate);
  const bad = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
  assert.equal(bad.status, 'unverified');
  assert.ok(bad.checks.at(-1).output.includes('TypeError'));
  assert.ok(bad.checks.at(-1).side === 'candidate');
  assert.ok(read(root, 'index.js').includes("require('is-number')"));
  write(candidate, 'index.js', read(baseline, 'index.js'));
  replace(candidate, numericHelper);
  const good = await verify(candidate, 'is-number', { baseline, tests: [focused] });
  assert.equal(good.status, 'verified', JSON.stringify(good));
  assert.deepEqual(good.dependencies.versionsRemoved, []);
  assert.deepEqual(good.dependencies.remainingPaths, [['to-regex-range@4.0.0', 'is-number@6.0.0']]);
  write(candidate, 'forgotten.mjs', "import 'is-number';");
  const missed = await verify(candidate, 'is-number', { baseline, tests: [focused] });
  assert.equal(missed.status, 'unverified');
  assert.equal(missed.references[0].file, 'forgotten.mjs');
});

test('a conflicting edit prevents applying any part of the patch', async (t) => {
  const root = fixture(t);
  const { baseline, candidate } = session(t, root);
  replace(root, 'const isNumber = specialConcurrentChange;');
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  write(candidate, focused, oddTest);
  const report = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
  assert.equal(report.status, 'conflict', JSON.stringify(report));
  assert.equal(report.applied, false);
  assert.ok(read(root, 'index.js').includes('specialConcurrentChange'));
  assert.ok(!fs.existsSync(path.join(root, focused)));
  assert.equal(read(root, 'package.json'), read(baseline, 'package.json'));
});

test('requires behavioral evidence, detects stale locks and unresolved runtime imports', async (t) => {
  const root = fixture(t);
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  const pkg = JSON.parse(read(candidate, 'package.json'));
  delete pkg.dependencies;
  write(candidate, 'package.json', JSON.stringify(pkg));
  write(candidate, 'unknown.cjs', 'exports.fromConfig = name => require(name);');
  const result = await verify(candidate, 'is-number', { baseline });
  assert.equal(result.status, 'unverified');
  assert.ok(result.issues.some((i) => i.includes('lockfile')));
  assert.ok(result.issues.some((i) => i.includes('focused caller test')));
  assert.equal(result.uncertainties[0].file, 'unknown.cjs');
  assert.deepEqual(result.checks, []);
});

test('rejects a removed dependency reintroduced under a scoped dev alias', async (t) => {
  const root = fixture(t);
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  const lock = JSON.parse(read(candidate, 'package-lock.json'));
  const pkg = lock.packages[''];
  delete pkg.dependencies;
  pkg.devDependencies = { '@scope/check': 'npm:is-number@6.0.0' };
  lock.packages['node_modules/@scope/check'] = { name: 'is-number', version: '6.0.0', dev: true };
  delete lock.packages['node_modules/is-number'];
  write(candidate, 'package.json', JSON.stringify(pkg));
  write(candidate, 'package-lock.json', JSON.stringify(lock));
  write(candidate, focused, oddTest);
  const report = await verify(candidate, 'is-number', { baseline, tests: [focused] });
  assert.equal(report.status, 'unverified');
  assert.deepEqual(report.issues, ['New direct alias for the original package: @scope/check']);
  assert.deepEqual(report.dependencies.remainingPaths, [['@scope/check@6.0.0']]);
});

test('a runtime engine name blocks removal even when the other loader calls are local', async (t) => {
  const root = fixture(t);
  write(
    root,
    'loader.cjs',
    [
      'function load(name) { return require(name); }',
      "load('./index');",
      'exports.engine = ext => load(ext.slice(1)).__express;'
    ].join('\n')
  );
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  write(candidate, focused, oddTest);
  const report = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
  assert.equal(report.status, 'unverified');
  assert.deepEqual(report.uncertainties, [{ file: 'loader.cjs', line: 1, detail: 'require(name)' }]);
  assert.deepEqual(report.checks, []);
  assert.equal(report.applied, false);
  assert.equal(read(root, 'package.json'), read(baseline, 'package.json'));
});

test('a successful empty project suite cannot verify or apply a broken change', async (t) => {
  const root = fixture(t, 'to-regex-range');
  const pkg = JSON.parse(read(root, 'package.json'));
  pkg.scripts = { test: 'node --test' };
  write(root, 'package.json', JSON.stringify(pkg));
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  const result = await verify(candidate, 'is-number', { baseline, applyTo: root });
  assert.equal(result.status, 'unverified');
  assert.match(result.issues.join(' '), /focused caller test/);
  assert.deepEqual(result.checks, []);
  assert.equal(result.applied, false);
  assert.equal(read(root, 'index.js'), read(baseline, 'index.js'));
});

test('focused tests must run assertions and exercise the dependency through the caller', async (t) => {
  const root = fixture(t, 'to-regex-range');
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  for (const [source, expected] of [
    ['', /assertion/],
    ["require('node:test').skip('check', () => {});", /passing test/],
    ["require('..')(1, 5);", /assertion/],
    ["require('node:assert')(true);", /project code/],
    ["require('..'); require('node:assert')(true);", /is-number/]
  ]) {
    write(candidate, focused, source);
    const report = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
    assert.equal(report.status, 'unverified', source);
    assert.match(report.checks.at(-1).output, expected);
    assert.equal(report.applied, false);
    assert.equal(read(root, 'index.js'), read(baseline, 'index.js'));
  }
});

test('a focused test cannot overwrite baseline source or be weakened by a candidate script', async (t) => {
  const root = fixture(t);
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  await assert.rejects(verify(candidate, 'is-number', { baseline, tests: ['index.js'] }), /new or unchanged/);
  write(candidate, focused, oddTest);
  const pkg = JSON.parse(read(candidate, 'package.json'));
  pkg.scripts = { test: 'node rewrite.cjs' };
  write(candidate, 'rewrite.cjs', "require('node:fs').writeFileSync('" + focused + "', '');");
  write(candidate, 'package.json', JSON.stringify(pkg));
  const report = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
  assert.equal(report.status, 'unverified');
  assert.match(report.checks.at(-1).output, /changed before execution/);
  assert.equal(report.applied, false);
  assert.equal(read(candidate, focused), oddTest);
});

test('snapshots include an ignored npm lockfile and staged and unstaged changes', (t) => {
  const root = fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: root });
  write(root, '.gitignore', 'package-lock.json\nbuild/\n');
  execFileSync('git', ['add', 'index.js'], { cwd: root });
  write(root, 'index.js', read(root, 'index.js') + '\n// in progress\n');
  write(root, 'build/ignored.txt', 'cached');
  const { baseline, candidate } = session(t, root);
  for (const dir of [baseline, candidate]) {
    assert.equal(read(dir, 'index.js'), read(root, 'index.js'));
    assert.equal(read(dir, 'package-lock.json'), read(root, 'package-lock.json'));
    assert.ok(!fs.existsSync(path.join(dir, 'build/ignored.txt')));
  }
});

test('rechecks the combined tree if a concurrent change introduces a new caller', async (t) => {
  const root = fixture(t);
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  write(candidate, focused, oddTest);
  write(root, 'new-caller.cjs', "module.exports = require('is-number');");
  const report = await verify(candidate, 'is-number', { baseline, tests: [focused], applyTo: root });
  assert.equal(report.status, 'unverified');
  assert.equal(report.references[0].file, 'new-caller.cjs');
  assert.equal(read(root, 'package.json'), read(baseline, 'package.json'));
});

test('a modified project test script cannot hide a regression in the baseline suite', async (t) => {
  const root = fixture(t, 'to-regex-range');
  write(root, 'test/legacy.cjs', rangeTest);
  const pkg = JSON.parse(read(root, 'package.json'));
  pkg.scripts = { test: 'node test/legacy.cjs' };
  write(root, 'package.json', JSON.stringify(pkg));
  const { baseline, candidate } = session(t, root);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  const updated = JSON.parse(read(candidate, 'package.json'));
  updated.scripts.test = 'node --version';
  write(candidate, 'package.json', JSON.stringify(updated));
  write(candidate, 'test/legacy.cjs', '');
  write(candidate, focused, "require('node:assert/strict').equal(require('..')(1, 5), '[1-5]');");
  const result = await verify(candidate, 'is-number', { baseline, tests: [focused] });
  assert.equal(result.status, 'unverified');
  assert.equal(result.checks.at(-1).side, 'candidate with original checks');
  assert.match(result.checks.at(-1).output, /expected the first argument/);
});
