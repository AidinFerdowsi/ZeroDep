import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(cwd, args, encoding = 'utf8') {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 128 * 1024 * 1024
  });
}

export function projectFiles(root) {
  let files;
  function walk(dir) {
    const result = [];
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) result.push(...walk(file));
      else result.push(file);
    }
    return result;
  }
  try {
    files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'])
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    if (!error.stderr?.includes('not a git repository')) throw error;
    files = walk('');
  }
  files.push('package.json', 'package-lock.json', 'npm-shrinkwrap.json');
  return [...new Set(files)]
    .filter(
      (file) =>
        !file.split('/').some((p) => p === 'node_modules' || p === '.git') &&
        fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })
    )
    .sort();
}

export function copyProject(root, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const file of projectFiles(root)) {
    const from = path.join(root, file),
      to = path.join(dest, file);
    const stat = fs.lstatSync(from);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (stat.isSymbolicLink()) {
      const link = fs.readlinkSync(from);
      const relative = path.relative(root, path.resolve(path.dirname(from), link));
      if (path.isAbsolute(link) || relative === '..' || relative.startsWith('..' + path.sep)) {
        throw new Error('Cannot isolate a symlink outside the project: ' + file);
      }
      fs.symlinkSync(link, to);
    } else if (stat.isFile()) {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, stat.mode & 0o777);
    } else {
      throw new Error('Cannot snapshot this project entry: ' + file);
    }
  }
}

export function prepare(root) {
  const session = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodep-session-'));
  const baseline = path.join(session, 'baseline'),
    candidate = path.join(session, 'candidate');
  try {
    copyProject(root, baseline);
    // Track the snapshot so tracked-but-ignored files survive subsequent copies.
    git(baseline, ['init', '-q']);
    git(baseline, ['add', '-f', '--', '.']);
    fs.cpSync(baseline, candidate, { recursive: true, verbatimSymlinks: true });
    return { session, baseline, candidate, original: root };
  } catch (error) {
    fs.rmSync(session, { recursive: true, force: true });
    throw error;
  }
}

export function makePatch(scratch, original, candidate) {
  const database = path.join(scratch, 'diff.git');
  git(scratch, ['init', '-q', '--bare', database]);
  const options = ['--git-dir=' + database, '-c', 'core.autocrlf=false', '-c', 'core.filemode=true'];
  function tree(directory) {
    fs.rmSync(path.join(database, 'index'), { force: true });
    const args = [...options, '--work-tree=' + directory];
    git(directory, [...args, 'add', '-f', '-A', '--', '.']);
    return git(directory, [...args, 'write-tree']).trim();
  }
  const trees = [tree(original), tree(candidate)];
  const diff = [...options, 'diff', '--no-renames', '--no-ext-diff', '--no-textconv'];
  const patchFile = path.join(scratch, 'change.patch');
  fs.writeFileSync(patchFile, git(scratch, [...diff, '--binary', ...trees], null));
  const changes = git(scratch, [...diff, '--numstat', '-z', ...trees])
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...name] = line.split('\t');
      return {
        file: name.join('\t'),
        added: added === '-' ? null : Number(added),
        removed: removed === '-' ? null : Number(removed)
      };
    });
  return {
    changes,
    matchesOriginal: (directory) => tree(directory) === trees[0],
    apply(to) {
      const args = [...options, '--work-tree=' + to, 'apply', '--whitespace=nowarn'];
      git(to, [...args, '--check', patchFile]);
      git(to, [...args, patchFile]);
    }
  };
}
