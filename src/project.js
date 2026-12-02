import fs from 'node:fs';
import path from 'node:path';
import Arborist from '@npmcli/arborist';

export const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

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
  const tree = await new Arborist({ path: root }).loadVirtual();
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
  return project.tree.edgesOut.get(name)?.to;
}

// Arborist resolves edges at their actual installed location, including nested copies and peers.
export function reachable(tree, skipDirect) {
  const parents = new Map([[tree, null]]);
  const queue = [tree];
  for (const node of queue) {
    for (const edge of node.edgesOut.values()) {
      if (node === tree && edge.name === skipDirect) continue;
      const next = edge.to;
      if (!next || parents.has(next)) continue;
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
