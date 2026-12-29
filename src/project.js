import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const execute = promisify(execFile);

async function queryPackages(root, lock) {
  // Isolate scans from project npm settings and give npm 12 the selected shrinkwrap as a lockfile.
  const cwd = lock ? fs.mkdtempSync(path.join(os.tmpdir(), 'zerodep-query-')) : root;
  try {
    if (lock) {
      fs.copyFileSync(path.join(root, 'package.json'), path.join(cwd, 'package.json'));
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify(lock));
    }
    const mode = lock ? '--package-lock-only' : '--no-package-lock-only';
    const { stdout } = await execute('npm', ['query', '*', mode, '--offline', '--ignore-scripts'], {
      cwd,
      shell: process.platform === 'win32',
      maxBuffer: 128 * 1024 * 1024
    });
    return JSON.parse(stdout);
  } finally {
    if (lock) fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// Ask npm for its resolved edges, including hoisted dependencies, peers and nested copies.
export async function readTree(root, lock) {
  const packages = await queryPackages(root, lock);
  const inventory = new Map();
  function add(location, pkg) {
    // An alias is installed under a different name from the one in its manifest.
    const name = location.split('node_modules/').at(-1) || pkg.name;
    const node = {
      name,
      version: pkg.version,
      path: path.join(root, location),
      package: pkg,
      edgesOut: new Map()
    };
    inventory.set(location, node);
    return node;
  }
  for (const pkg of packages) add(pkg.location, pkg);
  for (const pkg of packages) {
    const parent = inventory.get(pkg.location);
    for (const location of pkg.to) {
      let child = inventory.get(location);
      if (!child) {
        // npm reports a symlink's target once, but incoming edges point to the link.
        const target = lock
          ? lock.packages?.[location]?.resolved
          : path.relative(root, fs.realpathSync(path.join(root, location))).split(path.sep).join('/');
        const linked = inventory.get(target);
        if (!linked) throw new Error('npm query did not resolve ' + location);
        child = add(location, linked.package);
      }
      parent.edgesOut.set(child.name, child);
    }
  }
  const tree = inventory.get('');
  tree.inventory = inventory;
  return tree;
}

export async function readProject(directory) {
  const root = fs.realpathSync(directory);
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const manifest = read('package.json');
  if (manifest.workspaces)
    throw new Error('This release supports single-package npm projects. Found workspaces in ' + root);
  const lockfile = ['npm-shrinkwrap.json', 'package-lock.json'].find((file) =>
    fs.existsSync(path.join(root, file))
  );
  if (!lockfile) throw new Error('An npm lockfile is required in ' + root);
  const lock = read(lockfile);
  const tree = await readTree(root, lock);
  const direct = Object.keys(manifest.dependencies ?? {})
    .filter((name) => !Object.hasOwn(manifest.optionalDependencies ?? {}, name))
    .sort();
  const frozenRoot = lock.packages?.[''];
  const stale = [];
  if (frozenRoot) {
    for (const section of sections) {
      const declared = manifest[section] ?? {},
        locked = frozenRoot[section] ?? {};
      for (const name of new Set([...Object.keys(declared), ...Object.keys(locked)])) {
        if (declared[name] !== locked[name]) stale.push(section + '.' + name);
      }
    }
  }
  const pins = {};
  for (const file of ['.nvmrc', '.node-version']) {
    if (fs.existsSync(path.join(root, file)))
      pins[file] = fs.readFileSync(path.join(root, file), 'utf8').trim();
  }
  return {
    root,
    manifest,
    lockfile,
    tree,
    direct,
    stale,
    engines: manifest.engines?.node ?? null,
    runtimeFiles: pins
  };
}

export function packageNode(project, name) {
  return project.tree.edgesOut.get(name);
}

export function reachable(tree, skipDirect) {
  const parents = new Map([[tree, null]]);
  const queue = [tree];
  for (const node of queue) {
    for (const next of node.edgesOut.values()) {
      if (node === tree && next.name === skipDirect) continue;
      if (parents.has(next)) continue;
      parents.set(next, node);
      queue.push(next);
    }
  }
  return parents;
}

function inventory(tree) {
  return new Set(
    [...tree.inventory.values()]
      .filter((n) => n !== tree)
      .map((n) => (n.package.name || n.name) + '@' + n.version)
  );
}

function remainingPaths(tree, name, actualName) {
  const parents = reachable(tree),
    paths = [];
  for (const node of parents.keys()) {
    if (node === tree || (node.name !== name && node.package.name !== actualName)) continue;
    const chain = [];
    for (let at = node; at !== tree; at = parents.get(at)) chain.unshift(at.name + '@' + at.version);
    paths.push(chain);
  }
  return paths;
}

export function dependencyChanges(before, after, name, actualName, basis) {
  const original = inventory(before);
  const candidate = inventory(after);
  return {
    basis,
    locationsBefore: before.inventory.size - 1,
    locationsAfter: after.inventory.size - 1,
    versionsRemoved: [...original].filter((version) => !candidate.has(version)).sort(),
    versionsAdded: [...candidate].filter((version) => !original.has(version)).sort(),
    remainingPaths: remainingPaths(after, name, actualName ?? name)
  };
}
