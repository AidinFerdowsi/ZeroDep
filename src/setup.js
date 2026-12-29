import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, modify, parse } from 'jsonc-parser';
import semver from 'semver';
import { parse as parseToml } from 'smol-toml';
import metadata from '../package.json' with { type: 'json' };
import { fromNpx, installRuntime, managedEntry, root, runtimeInfo } from './runtime.js';

const localEntry = path.join(root, 'bin', 'zerodep.js');
const skill = fs.readFileSync(path.join(root, 'skills', 'zerodep', 'SKILL.md'), 'utf8');

function installed(name) {
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of extensions) {
      const file = path.join(dir, name + ext);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return true;
      } catch {
        // Keep looking on PATH.
      }
    }
  }
  return false;
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Expected a regular file at ' + file);
  return fs.readFileSync(file, 'utf8');
}

function settings(file, source) {
  const toml = file.endsWith('.toml');
  const cursor = file.endsWith('mcp.json');
  const key = toml ? 'mcp_servers' : 'mcpServers';
  const errors = [];
  let config;
  try {
    config = toml
      ? parseToml(source)
      : parse(source, errors, { allowTrailingComma: cursor, disallowComments: !cursor });
  } catch {
    throw new Error('Invalid TOML in ' + file);
  }
  const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (errors.length || !object(config) || (Object.hasOwn(config, key) && !object(config[key])))
    throw new Error('Invalid settings in ' + file);
  return config[key] ?? {};
}

function usesEntry(server, entry) {
  return server?.command === process.execPath && isDeepStrictEqual(server.args, [entry, 'mcp']);
}

function usesPath(server) {
  return server?.command === 'zerodep' && isDeepStrictEqual(server.args, ['mcp']);
}

function configure(file, text, entry) {
  const toml = file.endsWith('.toml');
  const server = { command: process.execPath, args: [entry, 'mcp'] };
  const source = text ?? (toml ? '' : '{}\n');
  const servers = settings(file, source);
  if (Object.hasOwn(servers, 'zerodep')) {
    const current = servers.zerodep;
    if (usesEntry(current, entry) || usesPath(current)) return text;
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
        modify(source, ['mcpServers', 'zerodep'], server, {
          formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes('\r\n') ? '\r\n' : '\n' }
        })
      );
  if (!isDeepStrictEqual({ ...settings(file, updated).zerodep }, server))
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

function agentFiles(agents) {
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
  return [...new Set(selected)].map((agent) => {
    if (!Object.hasOwn(clients, agent)) throw new Error('Unknown agent: ' + agent);
    const { config, skills } = clients[agent];
    return { agent, config, file: path.join(skills, 'skills', 'zerodep', 'SKILL.md') };
  });
}

const noAgents = 'No agents detected. Specify --agent codex, claude, or cursor.';

export function setup(agents, dryRun = false) {
  const selected = agentFiles(agents);
  if (!selected.length) throw new Error(noAgents);
  const entry = fromNpx ? managedEntry : localEntry;
  const changes = [];
  for (const { agent, config, file } of selected) {
    const before = read(config);
    changes.push({ agent, file: config, before, after: configure(config, before, entry) });
    const existing = read(file);
    if (existing !== undefined && existing !== skill)
      throw new Error('A different skill already exists at ' + file);
    changes.push({ agent, file, before: existing, after: skill });
  }

  const runtime = fromNpx ? runtimeInfo() : null;
  if (runtime?.status === 'incomplete' && !runtime.install)
    throw new Error('Newer runtime is incomplete. Run npx zerodep-agent@latest setup.');
  if (!dryRun) {
    if (runtime?.install) installRuntime(runtime);
    for (const change of changes) if (change.before !== change.after) write(change);
  }
  const files = changes.map(({ agent, file, before, after }) => ({
    agent,
    path: file,
    changed: before !== after
  }));
  if (runtime) {
    files.unshift({
      agent: 'zerodep',
      path: entry,
      changed: runtime.install,
      previousVersion: runtime.version,
      targetVersion: runtime.install ? metadata.version : runtime.version
    });
  }
  return { dryRun, files };
}

export function doctor(agents) {
  const checks = [];
  function check(name, inspect) {
    try {
      checks.push({ name, ok: true, detail: inspect() });
    } catch (error) {
      checks.push({ name, ok: false, detail: error.message });
    }
  }
  check('node', () => {
    if (!semver.satisfies(process.version, metadata.engines.node))
      throw new Error('Requires Node ' + metadata.engines.node);
    return process.version;
  });
  for (const tool of ['npm', 'git']) {
    const ok = installed(tool);
    checks.push({ name: tool, ok, detail: ok ? 'on PATH' : 'missing from PATH' });
  }
  const selected = agentFiles(agents);
  if (!selected.length) checks.push({ name: 'agents', ok: false, detail: noAgents });
  let managed = fromNpx;
  for (const { agent, config, file } of selected) {
    check(agent + ' MCP', () => {
      const text = read(config);
      const server = text === undefined ? null : settings(config, text).zerodep;
      if (!server) throw new Error('Missing ZeroDep server in ' + config + '. Run setup.');
      if (usesEntry(server, managedEntry)) managed = true;
      else if (usesPath(server)) {
        if (!installed('zerodep')) throw new Error('zerodep missing from PATH');
      } else if (!usesEntry(server, localEntry)) throw new Error('Different ZeroDep server in ' + config);
      if (server.enabled === false || server.disabled === true)
        throw new Error('ZeroDep is disabled in ' + config);
      return config;
    });
    check(agent + ' skill', () => {
      const text = read(file);
      if (text === undefined) throw new Error('Missing ' + file + '. Run setup.');
      if (text !== skill) throw new Error('Different skill at ' + file);
      return file;
    });
  }
  let runtime;
  if (managed) {
    check('runtime', () => {
      const { status, version } = runtimeInfo();
      runtime = { status, version, path: managedEntry };
      const detail = [status, version, managedEntry].filter(Boolean).join('  ');
      if (status !== 'current' && status !== 'newer')
        throw new Error(detail + '  Run npx zerodep-agent@latest setup.');
      return detail;
    });
  }
  return { ok: checks.every((c) => c.ok), version: metadata.version, runtime, checks };
}
