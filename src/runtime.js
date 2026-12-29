import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import metadata from '../package.json' with { type: 'json' };

export const root = path.dirname(import.meta.dirname);
export const fromNpx = root.split(path.sep).includes('_npx');
const runtime = path.join(os.homedir(), '.zerodep', 'runtime');
const modules = path.join(runtime, 'node_modules');
export const managedEntry = path.join(modules, metadata.name, 'bin', 'zerodep.js');

export function runtimeInfo(directory = modules) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return { version: null, status: 'missing', install: true };
  const pkg = path.join(directory, metadata.name);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  } catch {
    throw new Error('Cannot read ZeroDep runtime metadata in ' + directory);
  }
  if (
    !stat.isDirectory() ||
    !fs.lstatSync(pkg).isDirectory() ||
    manifest?.name !== metadata.name ||
    !semver.valid(manifest.version)
  )
    throw new Error('Unrecognized ZeroDep runtime in ' + directory);

  const { version } = manifest;
  const newer = semver.gt(version, metadata.version);
  for (const file of ['bin/zerodep.js', 'src/mcp.js']) {
    if (!fs.statSync(path.join(pkg, file), { throwIfNoEntry: false })?.isFile())
      return { version, status: 'incomplete', install: !newer };
  }
  if (semver.lt(version, metadata.version)) return { version, status: 'outdated', install: true };
  return { version, status: newer ? 'newer' : 'current', install: false };
}

export function installRuntime(previous) {
  fs.mkdirSync(runtime, { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(runtime), '.setup-'));
  const next = path.join(stage, 'node_modules');
  const backup = path.join(stage, 'previous');
  let swapped = false;
  try {
    execFileSync(
      process.execPath,
      [
        process.env.npm_execpath,
        'install',
        '--prefix',
        stage,
        '--install-links',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-save',
        '--prefer-offline',
        root
      ],
      { cwd: stage, stdio: ['ignore', 'ignore', 'inherit'] }
    );
    if (runtimeInfo(next).status !== 'current')
      throw new Error('Could not install ZeroDep ' + metadata.version);
    // Load the new server before touching the runtime used by existing agent settings.
    const check = "import './node_modules/zerodep-agent/src/mcp.js'";
    execFileSync(process.execPath, ['--input-type=module', '-e', check], { cwd: stage });
    if (runtimeInfo().version !== previous.version)
      throw new Error('Runtime changed during setup. Retry setup.');
    if (previous.version) fs.renameSync(modules, backup);
    try {
      fs.renameSync(next, modules);
      swapped = true;
    } catch (error) {
      if (previous.version) fs.renameSync(backup, modules);
      throw error;
    }
  } finally {
    // Keep the backup if the filesystem also refused the rollback.
    if (swapped || !fs.existsSync(backup)) fs.rmSync(stage, { recursive: true, force: true });
  }
}
