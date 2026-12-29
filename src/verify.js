import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Arborist from '@npmcli/arborist';
import semver from 'semver';
import { binNames, evidence } from './evidence.js';
import { dependencyChanges, packageNode, readProject, sections } from './project.js';
import { copyProject, makePatch } from './worktree.js';

const buildChecks = ['build', 'typecheck', 'type-check', 'check:types', 'check-types'];
function validationScripts(scripts) {
  const tests = scripts.test
    ? ['test']
    : scripts['test:ci']
      ? ['test:ci']
      : ['test:unit', 'test:integration', 'test:e2e'];
  return [...buildChecks, ...tests].filter((name) => scripts[name]);
}
const testFile = /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|\.|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function run(cwd, command, args, coverage) {
  return new Promise((resolve) => {
    let output = '',
      timedOut = false;
    const env = { ...process.env, CI: 'true', npm_config_update_notifier: 'false' };
    // A parent node:test worker otherwise makes a nested test runner silently skip every file.
    delete env.NODE_TEST_CONTEXT;
    if (coverage) env.NODE_V8_COVERAGE = coverage;
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32' && command === 'npm',
      env
    });
    const collect = (chunk) => {
      output = (output + chunk).slice(-12000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* The process already exited. */
      }
    }, 300000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ passed: false, output: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (coverage && code === 0 && !/^# pass [1-9]\d*\s*$/m.test(output))
        return resolve({ passed: false, output: 'The focused file ran no passing tests.' });
      resolve(
        code === 0 && !timedOut
          ? { passed: true }
          : {
              passed: false,
              exitCode: code,
              output: (timedOut ? 'Timed out after five minutes.\n' : '') + output.trim()
            }
      );
    });
  });
}

// Node counts even an empty file as a passing test. Check what actually ran in the test worker.
const assertions = new Set([assert.name, ...Object.keys(assert).filter((key) => /^[a-z]/.test(key))]);
function checkCoverage(coverage, dir, file, target) {
  let asserted = false,
    caller = false,
    exercised = false;
  const ran = (fn) => fn.ranges[0].count > 0;
  const focus = path.join(dir, file);
  for (const entry of fs.readdirSync(coverage)) {
    const { result } = JSON.parse(fs.readFileSync(path.join(coverage, entry)));
    if (!result.some((s) => s.url.startsWith('file:') && fileURLToPath(s.url) === focus)) continue;
    for (const { url, functions } of result) {
      if (url === 'node:assert')
        asserted ||= functions.some((fn) => assertions.has(fn.functionName) && ran(fn));
      if (!url.startsWith('file:')) continue;
      const source = fileURLToPath(url);
      if (!source.startsWith(dir + path.sep) || source === focus) continue;
      const relative = path.relative(dir, source).split(path.sep).join('/');
      if (!relative.split('/').includes('node_modules') && !testFile.test(relative))
        caller ||= functions.some(ran);
      if (
        target &&
        source.startsWith(target.path + path.sep) &&
        !path.relative(target.path, source).split(path.sep).includes('node_modules')
      ) {
        // Loading a module that exports a function doesn't exercise that function.
        exercised ||= (functions.length === 1 ? functions : functions.slice(1)).some(ran);
      }
    }
  }
  if (!asserted) return 'The focused file ran no node:assert assertions.';
  if (!caller) return 'The focused file did not execute project code outside the tests.';
  if (target && !exercised) return 'The focused file did not exercise ' + target.name + ' in the baseline.';
}

function focusedTest(file, baseline, candidate) {
  const relative = path.normalize(file);
  if (
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('..') ||
    relative.split(path.sep).includes('node_modules') ||
    !/\.[cm]?[jt]s$/.test(relative)
  ) {
    throw new Error('Supply a project-relative Node test file: ' + file);
  }
  const from = path.join(candidate, relative),
    to = path.join(baseline, relative);
  if (fs.realpathSync(from) !== from || !fs.statSync(from).isFile())
    throw new Error('Expected a regular test file: ' + file);
  const contents = fs.readFileSync(from);
  if (
    fs.lstatSync(to, { throwIfNoEntry: false }) &&
    (fs.realpathSync(to) !== to || !fs.readFileSync(to).equals(contents))
  )
    throw new Error('Use a new or unchanged focused test file: ' + file);
  return { file: relative, contents };
}

async function runFocused(scratch, dir, args, { file, contents }, target) {
  const dest = path.join(dir, file);
  if (target && !fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.realpathSync(path.dirname(dest)) !== path.dirname(dest))
      throw new Error('A test directory is a symlink: ' + file);
    fs.writeFileSync(dest, contents, { flag: 'wx' });
  }
  if (!fs.existsSync(dest) || fs.realpathSync(dest) !== dest || !fs.readFileSync(dest).equals(contents))
    return { passed: false, output: 'Focused test changed before execution: ' + file };
  const coverage = fs.mkdtempSync(path.join(scratch, 'coverage-'));
  const result = await run(dir, process.execPath, args, coverage);
  if (!result.passed) return result;
  const issue = checkCoverage(coverage, dir, file, target);
  return issue ? { passed: false, output: issue } : result;
}

export async function verify(directory, name, { baseline, tests = [], applyTo } = {}, recheck = true) {
  if (!baseline) throw new Error('verify requires a baseline directory.');
  const original = fs.realpathSync(baseline),
    candidate = fs.realpathSync(directory);
  if (original === candidate)
    throw new Error('Use different directories for the original and candidate projects.');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zerodep-verify-')));
  const before = path.join(scratch, 'before'),
    after = path.join(scratch, 'after');
  const report = {
    package: name,
    status: 'unverified',
    node: process.version,
    issues: [],
    checks: [],
    applied: false
  };
  try {
    copyProject(original, before);
    copyProject(candidate, after);
    const [old, current] = await Promise.all([readProject(before), readProject(after)]);
    const target = packageNode(old, name);
    if (!old.direct.includes(name) || !target)
      throw new Error('Baseline must lock a direct runtime dependency named ' + name);
    if (old.manifest.name !== current.manifest.name) report.issues.push('The project names differ.');
    if (sections.some((section) => Object.hasOwn(current.manifest[section] ?? {}, name)))
      report.issues.push('The candidate still declares ' + name);
    for (const p of [old, current]) {
      if (p.stale.length)
        report.issues.push(
          (p === old ? 'Baseline' : 'Candidate') +
            ' lockfile disagrees with package.json: ' +
            p.stale.join(', ')
        );
      if (p.engines && !semver.satisfies(process.versions.node, p.engines, { includePrerelease: true })) {
        report.issues.push('Verification runtime ' + process.version + ' is outside ' + p.engines);
      }
    }
    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dep of Object.keys(current.manifest[section] ?? {})) {
        if (!Object.hasOwn(old.manifest[section] ?? {}, dep))
          report.issues.push('New ' + section + ' entry: ' + dep);
      }
    }
    for (const edge of current.tree.edgesOut.values()) {
      if (edge.to?.package.name === target.package.name && !old.tree.edgesOut.has(edge.name))
        report.issues.push('New direct alias for the original package: ' + edge.name);
    }
    const uses = evidence(current, [name], new Map([[name, binNames(target, name)]])).get(name);
    report.references = uses.references;
    report.uncertainties = uses.uncertainties;
    if (uses.references.length) report.issues.push('The candidate still references ' + name);
    if (uses.uncertainties.length)
      report.issues.push('Unresolved module references prevent verifying removal.');
    report.dependencies = {
      directBefore: old.direct.length,
      directAfter: current.direct.length,
      ...dependencyChanges(old.tree, current.tree, name, target.package.name, 'lockfile')
    };
    const patch = makePatch(scratch, before, after);
    report.changes = patch.changes;
    const scripts = current.manifest.scripts ?? {},
      originalScripts = old.manifest.scripts ?? {};
    const originalChecks = validationScripts(originalScripts);
    if (!tests.length) {
      report.issues.push('Supply a focused caller test with --test to compare both versions.');
    }
    if (report.issues.length) return report;
    const focused = tests.map((file) => focusedTest(file, before, after));
    const runs = [
      ['baseline', before, originalScripts],
      ['candidate', after, scripts]
    ];
    const originalTests = patch.changes
      .map((change) => change.file)
      .filter((file) => testFile.test(file) && fs.existsSync(path.join(before, file)));
    const scriptKeys = originalChecks.flatMap((s) => [s, 'pre' + s, 'post' + s]);
    const candidateChecks = validationScripts(scripts);
    if (
      originalTests.length ||
      originalChecks.some((s) => !candidateChecks.includes(s)) ||
      scriptKeys.some((s) => originalScripts[s] !== scripts[s])
    ) {
      // Edits to tests or scripts are legitimate. Also exercise the candidate with the old checks.
      const replay = path.join(scratch, 'original-checks');
      copyProject(after, replay);
      for (const file of originalTests) {
        fs.mkdirSync(path.dirname(path.join(replay, file)), { recursive: true });
        fs.cpSync(path.join(before, file), path.join(replay, file), { verbatimSymlinks: true });
      }
      const replayScripts = { ...scripts };
      for (const key of scriptKeys) {
        if (originalScripts[key] === undefined) delete replayScripts[key];
        else replayScripts[key] = originalScripts[key];
      }
      fs.writeFileSync(
        path.join(replay, 'package.json'),
        JSON.stringify({ ...current.manifest, scripts: replayScripts }, null, 2)
      );
      runs.push(['candidate with original checks', replay, originalScripts]);
    }
    let baselineInstall;
    for (const [side, dir, declared] of runs) {
      const commands = [['npm', ['ci', '--include=dev', '--no-audit', '--no-fund']]];
      for (const script of validationScripts(declared)) commands.push(['npm', ['run', script]]);
      if (side !== 'candidate with original checks')
        for (const test of focused)
          commands.push([process.execPath, ['--test', '--test-reporter=tap', './' + test.file], test]);
      for (const [exe, args, test] of commands) {
        const result = test
          ? await runFocused(scratch, dir, args, test, side === 'baseline' ? target : null)
          : await run(dir, exe, args);
        const command = [exe === process.execPath ? 'node' : exe, ...args].join(' ');
        report.checks.push({ side, command, ...result });
        if (!result.passed) {
          report.issues.push(side + ' failed: ' + command);
          return report;
        }
        if (args[0] === 'ci' && (side === 'baseline' || side === 'candidate')) {
          const installed = await new Arborist({ path: dir }).loadActual();
          if (side === 'baseline') baselineInstall = installed;
          else
            Object.assign(
              report.dependencies,
              dependencyChanges(baselineInstall, installed, name, target.package.name, 'installed')
            );
        }
      }
    }
    report.status = 'verified';
    if (applyTo) {
      const destination = fs.realpathSync(applyTo);
      try {
        const live = path.join(scratch, 'destination');
        copyProject(destination, live);
        if (!patch.matchesOriginal(live)) {
          if (!recheck) throw new Error('The destination changed again during verification.');
          const merged = path.join(scratch, 'merged');
          copyProject(live, merged);
          patch.apply(merged);
          return await verify(merged, name, { baseline: live, tests, applyTo: destination }, false);
        }
        patch.apply(destination);
        report.applied = true;
      } catch (error) {
        report.status = 'conflict';
        report.issues.push('Could not apply the verified patch: ' + (error.stderr?.trim() || error.message));
      }
    }
    return report;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
