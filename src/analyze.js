import { readProject, packageNode, reachable } from './project.js';
import { binNames, evidence } from './evidence.js';
import { prepare } from './worktree.js';

export async function analyze(directory, name, makeCopies = false) {
  const project = await readProject(directory);
  if (name !== undefined && !project.direct.includes(name))
    throw new Error('Expected a direct runtime dependency in package.json: ' + name);
  const names = name === undefined ? project.direct : [name];
  const bins = new Map(names.map((n) => [n, binNames(packageNode(project, n), n)]));
  const uses = evidence(project, names, bins);
  const total = reachable(project.tree).size;
  const packages = names.map((n) => {
    const node = packageNode(project, n);
    const { references, uncertainties } = uses.get(n);
    const concerns = [];
    if (!node || project.stale.length) concerns.push('The manifest and lockfile need reconciliation.');
    if (uncertainties.length) concerns.push('Some module references could not be resolved statically.');
    if (!references.length) concerns.push('No static use was found. Check framework and plugin conventions.');
    if (references.some((r) => r.kind === 'public export'))
      concerns.push('The dependency is exposed to callers of this project.');
    if (references.some((r) => r.kind === 'side-effect import'))
      concerns.push('Importing this package runs it for its side effects.');
    return {
      name: n,
      version: node?.version ?? null,
      declared: project.manifest.dependencies[n],
      removableLockLocations: total - reachable(project.tree, n).size,
      filesUsing: new Set(references.map((r) => r.file)).size,
      referenceCount: references.length,
      concerns,
      ...(name === undefined ? {} : { binaries: bins.get(n), references, uncertainties })
    };
  });
  packages.sort(
    (a, b) =>
      a.concerns.length - b.concerns.length ||
      a.filesUsing - b.filesUsing ||
      b.removableLockLocations - a.removableLockLocations ||
      a.name.localeCompare(b.name)
  );
  const info = {
    project: project.root,
    nodeRange: project.engines,
    runtimeFiles: project.runtimeFiles,
    lockfile: project.lockfile
  };
  if (name === undefined) return { ...info, packages };
  return { ...info, ...packages[0], ...(makeCopies ? { workspace: prepare(project.root) } : {}) };
}
