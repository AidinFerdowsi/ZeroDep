import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';

function installed(name) {
  return (process.env.PATH || '')
    .split(path.delimiter)
    .some((dir) =>
      (process.platform === 'win32' ? ['.exe', '.cmd'] : ['']).some((ext) =>
        fs.existsSync(path.join(dir, name + ext))
      )
    );
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Expected a regular file at ' + file);
  return fs.readFileSync(file, 'utf8');
}

function configure(file, text, server) {
  const toml = file.endsWith('.toml');
  const cursor = file.endsWith('mcp.json');
  const key = toml ? 'mcp_servers' : 'mcpServers';
  function settings(source) {
    const errors = [];
    let config;
    try {
      config = toml
        ? parseToml(source)
        : parse(source, errors, {
            allowTrailingComma: cursor,
            disallowComments: !cursor
          });
    } catch {
      throw new Error('Invalid TOML in ' + file);
    }
    const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (errors.length || !object(config) || (Object.hasOwn(config, key) && !object(config[key])))
      throw new Error('Invalid settings in ' + file);
    return config[key] ?? {};
  }
  const source = text ?? (toml ? '' : '{}\n');
  const servers = settings(source);
  if (Object.hasOwn(servers, 'zerodep')) {
    const current = servers.zerodep;
    if (current?.command === server.command && isDeepStrictEqual(current.args, server.args)) return text;
    if (current?.command === 'zerodep' && isDeepStrictEqual(current.args, ['mcp'])) return text;
    throw new Error('A different zerodep MCP server is configured in ' + file);
  }
  const updated = toml
    ? source +
      (source ? '\n\n' : '') +
      '[mcp_servers.zerodep]\ncommand = ' +
      JSON.stringify(server.command) +
      '\nargs = ' +
      JSON.stringify(server.args) +
      '\n'
    : applyEdits(
        source,
        modify(source, [key, 'zerodep'], server, {
          formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes('\r\n') ? '\r\n' : '\n' }
        })
      );
  if (!isDeepStrictEqual({ ...settings(updated).zerodep }, server))
    throw new Error('Could not add the zerodep MCP server to ' + file);
  return updated;
}

function write({ file, before, after }) {
  const tmp = file + '.zerodep-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, after, { mode: 0o600, flag: 'wx' });
  try {
    if (read(file) !== before) throw new Error('Settings changed during setup. Retry for ' + file);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function setup(agents, dryRun = false) {
  const home = os.homedir();
  const codex = process.env.CODEX_HOME || path.join(home, '.codex');
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const cursor = path.join(home, '.cursor');
  const clients = {
    codex: { config: path.join(codex, 'config.toml'), skills: path.join(home, '.agents'), dir: codex },
    claude: {
      config: path.join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
      skills: claude,
      dir: claude
    },
    cursor: { config: path.join(cursor, 'mcp.json'), skills: cursor, dir: cursor }
  };
  const selected =
    agents?.map((a) => (a === 'claude-code' ? 'claude' : a)) ??
    Object.keys(clients).filter((name) => {
      const { dir, config } = clients[name];
      return (
        fs.existsSync(dir) ||
        fs.existsSync(config) ||
        installed(name) ||
        (name === 'cursor' && installed('cursor-agent'))
      );
    });
  if (!selected.length) throw new Error('No agents detected. Specify --agent codex, claude, or cursor.');

  const root = path.dirname(import.meta.dirname);
  const fromNpx = root.split(path.sep).includes('_npx');
  const runtime = path.join(home, '.zerodep', 'runtime');
  const entry = path.join(
    fromNpx ? path.join(runtime, 'node_modules', 'zerodep-agent') : root,
    'bin',
    'zerodep.js'
  );
  const server = { command: process.execPath, args: [entry, 'mcp'] };
  const skill = fs.readFileSync(path.join(root, 'skills', 'zerodep', 'SKILL.md'), 'utf8');
  const changes = [];
  for (const agent of new Set(selected)) {
    if (!Object.hasOwn(clients, agent)) throw new Error('Unknown agent: ' + agent);
    const { config, skills } = clients[agent];
    const before = read(config);
    changes.push({ agent, file: config, before, after: configure(config, before, server) });
    const file = path.join(skills, 'skills', 'zerodep', 'SKILL.md');
    const existing = read(file);
    if (existing !== undefined && existing !== skill)
      throw new Error('A different skill already exists at ' + file);
    changes.push({ agent, file, before: existing, after: skill });
  }

  // npx caches are disposable. Give the MCP server a stable executable outside the cache.
  const install = fromNpx && !fs.existsSync(entry);
  if (!dryRun) {
    if (install) {
      fs.mkdirSync(runtime, { recursive: true });
      execFileSync(
        process.execPath,
        [
          process.env.npm_execpath,
          'install',
          '--prefix',
          runtime,
          '--install-links',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--no-save',
          '--prefer-offline',
          root
        ],
        { cwd: runtime, stdio: ['ignore', 'ignore', 'inherit'] }
      );
      if (!fs.existsSync(entry)) throw new Error('Could not install ZeroDep under ' + runtime);
    }
    for (const change of changes) if (change.before !== change.after) write(change);
  }
  const files = changes.map(({ agent, file, before, after }) => ({
    agent,
    path: file,
    changed: before !== after
  }));
  if (fromNpx) files.unshift({ agent: 'zerodep', path: entry, changed: install });
  return { dryRun, files };
}
