import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const callers = {
  'is-odd': require.resolve('is-odd'),
  'to-regex-range': require.resolve('to-regex-range')
};
export const cli = fileURLToPath(new URL('../bin/zerodep.js', import.meta.url));
const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url)));
export const write = (dir, file, value) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), value);
};
export const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
export function fixture(t, consumer = 'is-odd', shared = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zerodep-fixture-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dependencies = { 'is-number': '6.0.0', ...(shared ? { 'to-regex-range': '4.0.0' } : {}) };
  const manifest = { name: 'consumer', version: '1.0.0', dependencies };
  const packages = { '': manifest };
  for (const [name, version] of Object.entries(dependencies)) {
    const item = Object.entries(lock.packages).find(
      ([key, value]) => key.endsWith('node_modules/' + name) && value.version === version
    );
    assert.ok(item, 'pinned npm fixture ' + name);
    const { dev, ...metadata } = item[1];
    packages['node_modules/' + name] = metadata;
  }
  write(root, 'package.json', JSON.stringify(manifest, null, 2) + '\n');
  write(
    root,
    'package-lock.json',
    JSON.stringify(
      { name: manifest.name, version: manifest.version, lockfileVersion: 3, packages },
      null,
      2
    ) + '\n'
  );
  fs.copyFileSync(callers[consumer], path.join(root, 'index.js'));
  return root;
}
export function uninstall(dir) {
  execFileSync(
    'npm',
    [
      'uninstall',
      'is-number',
      '--package-lock-only',
      '--ignore-scripts',
      '--offline',
      '--no-audit',
      '--no-fund'
    ],
    { cwd: dir, stdio: 'pipe' }
  );
}
export function replace(dir, implementation) {
  const source = read(dir, 'index.js');
  write(dir, 'index.js', source.replace("const isNumber = require('is-number');", implementation));
}
export const focused = 'test/replacement.test.cjs';
export const oddTest = `const assert = require('node:assert/strict');
const isOdd = require('..');
const values = [-8,-1,-0,0,1,2,7,1.5,NaN,Infinity,-Infinity,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1,'3','01','-8','1.5','','  ',null,undefined,true,[],[3],{},3n,Symbol()];
for (const value of values) {
  let n;
  try { n = Math.abs(value); } catch (e) { assert.throws(() => isOdd(value), { name: e.name, message: e.message }); continue; }
  if (!Number.isFinite(n)) assert.throws(() => isOdd(value), { name:'TypeError', message:'expected a number' });
  else if (!Number.isInteger(n)) assert.throws(() => isOdd(value), /expected an integer/);
  else if (!Number.isSafeInteger(n)) assert.throws(() => isOdd(value), /maximum safe integer/);
  else assert.equal(isOdd(value), n % 2 === 1);
}
`;
export const rangeTest = `const assert = require('node:assert/strict');
const range = require('..');
assert.equal(range(1, 5), '[1-5]');
assert.equal(range('01', '05'), '0[1-5]');
assert.equal(range('003'), '003');
for (const value of ['', '   ', Infinity, null, true, {}]) assert.throws(() => range(value, 5), TypeError);
`;
export const numericHelper = `function isNumber(value) {
  const numeric = +value;
  return Number.isFinite(numeric) && (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''));
}`;
