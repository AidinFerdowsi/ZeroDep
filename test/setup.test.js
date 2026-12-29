import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cli, read, write } from './fixture.js';

const skill = fs.readFileSync(new URL('../skills/zerodep/SKILL.md', import.meta.url), 'utf8');
const project = path.resolve(cli, '../..');
const version = JSON.parse(read(project, 'package.json')).version;

function profile(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zerodep setup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function run(...args) {
    return spawnSync(process.execPath, [cli, 'setup', ...args], {
      cwd: root,
      env: { HOME: root, USERPROFILE: root, PATH: root, SystemRoot: process.env.SystemRoot },
      encoding: 'utf8'
    });
  }
  function snapshot() {
    return fs
      .readdirSync(root, { recursive: true })
      .sort()
      .map((file) => {
        const stat = fs.statSync(path.join(root, file));
        return stat.isFile() ? [file, stat.mtimeMs, read(root, file)] : [file];
      });
  }
  return { root, run, snapshot };
}

test('setup detects all three clients, previews safely, preserves user settings and is idempotent', (t) => {
  const { root, run, snapshot } = profile(t);
  const toml = '# user comment\n[mcp_servers.other]\ncommand = "other"\n';
  const claude = { theme: 'dark', mcpServers: { other: { command: 'other' } } };
  const cursor = '{\n  // user comment\n  "mcpServers": { "other": { "command": "other" }, },\n}\n';
  write(root, '.codex/config.toml', toml);
  write(root, '.claude.json', JSON.stringify(claude));
  write(root, '.cursor/mcp.json', cursor);
  const before = snapshot();
  const preview = run('--dry-run', '--json');
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const plan = JSON.stringify(JSON.parse(preview.stdout));
  for (const name of ['codex', 'claude', 'cursor']) assert.ok(plan.includes(name));
  assert.deepEqual(snapshot(), before);

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const config = read(root, '.codex/config.toml');
  assert.ok(config.includes(toml.trim()));
  assert.ok(config.includes('[mcp_servers.zerodep]'));
  assert.ok(config.includes(JSON.stringify(process.execPath)));
  assert.ok(config.includes(JSON.stringify(cli)));
  assert.ok(config.includes('"mcp"'));
  const updated = JSON.parse(read(root, '.claude.json'));
  assert.equal(updated.theme, claude.theme);
  const jsonc = read(root, '.cursor/mcp.json');
  assert.ok(jsonc.includes('// user comment'));
  const editor = JSON.parse(jsonc.replace('// user comment', '').replace(/,\s*}/g, '}'));
  for (const client of [updated, editor]) {
    assert.deepEqual(client.mcpServers.other, claude.mcpServers.other);
    assert.equal(client.mcpServers.zerodep.command, process.execPath);
    assert.deepEqual(client.mcpServers.zerodep.args, [cli, 'mcp']);
  }
  for (const dir of ['.agents', '.claude', '.cursor']) {
    assert.equal(read(root, dir + '/skills/zerodep/SKILL.md'), skill);
  }
  const installed = snapshot();
  const repeat = run('--json');
  assert.equal(repeat.status, 0, repeat.stderr || repeat.stdout);
  assert.deepEqual(snapshot(), installed);
});

test('repeated --agent selects new clients and skips a detected client', (t) => {
  const { root, run } = profile(t);
  fs.mkdirSync(path.join(root, '.claude'));
  const result = run('--agent', 'cursor', '--agent', 'codex');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(read(root, '.cursor/mcp.json')).mcpServers.zerodep);
  assert.ok(read(root, '.codex/config.toml').includes('[mcp_servers.zerodep]'));
  assert.ok(!fs.existsSync(path.join(root, '.claude.json')));
  assert.deepEqual(fs.readdirSync(path.join(root, '.claude')), []);
});

test('setup reports missing or unknown agents without changing the profile', (t) => {
  const { run, snapshot } = profile(t);
  const before = snapshot();
  for (const args of [[], ['--agent', 'unknown']]) {
    const result = run(...args, '--json');
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /agent/);
    assert.deepEqual(snapshot(), before);
  }
});

test('invalid settings and conflicting servers or skills abort setup before any writes', (t) => {
  for (const [file, content] of [
    ['.cursor/mcp.json', '{"mcpServers":'],
    ['.codex/config.toml', '[mcp_servers.broken'],
    ['.claude.json', '{"mcpServers":{"zerodep":{"command":"custom"}}}'],
    ['.cursor/skills/zerodep/SKILL.md', 'A custom skill']
  ]) {
    const { root, run, snapshot } = profile(t);
    write(root, file, content);
    const before = snapshot();
    const result = run('--agent', 'codex', '--agent', 'claude', '--agent', 'cursor', '--json');
    assert.equal(result.status, 1, file + ': ' + result.stdout);
    assert.ok(JSON.parse(result.stdout).error, file);
    assert.deepEqual(snapshot(), before, file);
  }
});

function npxProfile(t) {
  const { root } = profile(t);
  const source = path.join(root, '_npx', 'package');
  const runtime = path.join(root, '.zerodep/runtime/node_modules/zerodep-agent');
  for (const file of ['package.json', 'bin', 'src', 'skills'])
    fs.cpSync(path.join(project, file), path.join(source, file), { recursive: true });
  fs.symlinkSync(path.join(project, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  // Stand in for npm so the upgrade tests never need a registry or populated cache.
  const installer = path.join(root, 'install.cjs');
  write(
    root,
    'install.cjs',
    [
      "const fs = require('node:fs');",
      "const prefix = process.argv[process.argv.indexOf('--prefix') + 1];",
      "fs.cpSync(process.argv.at(-1), prefix + '/node_modules/zerodep-agent', { recursive: true });"
    ].join('\n')
  );
  function run(...args) {
    return spawnSync(process.execPath, [path.join(source, 'bin/zerodep.js'), ...args, '--json'], {
      cwd: root,
      env: {
        HOME: root,
        USERPROFILE: root,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        npm_execpath: installer
      },
      encoding: 'utf8'
    });
  }
  return { root, runtime, run };
}

test('npx previews and upgrades only the managed runtime, preserving agent settings', (t) => {
  const { root, runtime, run } = npxProfile(t);
  const configs = ['.codex/config.toml', '.claude.json', '.cursor/mcp.json'];
  write(root, configs[0], '# keep this\n[features]\nexample = true\n');
  write(root, configs[1], '{"theme":"dark","mcpServers":{"other":{"command":"other"}}}');
  write(root, configs[2], '{ // keep this\n"mcpServers": {},\n}');
  const setup = run('setup');
  assert.equal(setup.status, 0, setup.stderr || setup.stdout);
  const custom = JSON.parse(read(root, configs[1]));
  custom.mcpServers.zerodep.env = { EXAMPLE: 'private-value' };
  write(root, configs[1], JSON.stringify(custom));
  const skills = ['.agents', '.claude', '.cursor'].map((dir) => dir + '/skills/zerodep/SKILL.md');
  const files = [...configs, ...skills];
  const settings = () => files.map((f) => [read(root, f), fs.statSync(path.join(root, f)).mtimeMs]);
  const original = settings();
  const manifest = JSON.parse(read(runtime, 'package.json'));
  write(runtime, 'package.json', JSON.stringify({ ...manifest, version: '0.1.1' }));
  const stale = run('doctor');
  assert.equal(stale.status, 1);
  assert.equal(JSON.parse(stale.stdout).runtime.status, 'outdated');
  assert.doesNotMatch(stale.stdout, /private-value/);
  const preview = JSON.parse(run('setup', '--dry-run').stdout);
  const changes = preview.files.filter((f) => f.changed);
  assert.deepEqual(changes.map((f) => f.agent), ['zerodep']);
  assert.equal(changes[0].previousVersion, '0.1.1');
  assert.equal(changes[0].targetVersion, version);
  assert.equal(JSON.parse(read(runtime, 'package.json')).version, '0.1.1');
  const upgrade = run('setup');
  assert.equal(upgrade.status, 0, upgrade.stderr || upgrade.stdout);
  assert.equal(JSON.parse(read(runtime, 'package.json')).version, version);
  const healthy = run('doctor');
  assert.equal(healthy.status, 0, healthy.stdout);
  assert.equal(JSON.parse(healthy.stdout).ok, true);
  assert.equal(JSON.parse(healthy.stdout).runtime.version, version);
  assert.ok(JSON.parse(run('setup').stdout).files.every((f) => !f.changed));
  assert.deepEqual(settings(), original);
});

test('failed installs keep the previous runtime and older CLIs cannot downgrade it', (t) => {
  const { root, runtime, run } = npxProfile(t);
  const args = ['setup', '--agent', 'codex'];
  assert.equal(run(...args).status, 0);
  const manifest = JSON.parse(read(runtime, 'package.json'));
  const config = read(root, '.codex/config.toml');
  write(runtime, 'package.json', JSON.stringify({ ...manifest, version: '0.1.1' }));
  const installer = read(root, 'install.cjs');
  const breakServer = "fs.writeFileSync(prefix + '/node_modules/zerodep-agent/src/mcp.js', 'throw Error()');";
  write(root, 'install.cjs', installer + '\n' + breakServer);
  assert.equal(run(...args).status, 1);
  assert.equal(JSON.parse(read(runtime, 'package.json')).version, '0.1.1');
  assert.deepEqual(fs.readdirSync(path.join(root, '.zerodep')), ['runtime']);
  write(root, 'install.cjs', 'process.exit(1);');
  assert.equal(run(...args).status, 1);
  assert.equal(JSON.parse(read(runtime, 'package.json')).version, '0.1.1');
  assert.ok(fs.existsSync(path.join(runtime, 'bin/zerodep.js')));
  const newer = version.replace(/\d+$/, (n) => Number(n) + 10);
  write(runtime, 'package.json', JSON.stringify({ ...manifest, version: newer }));
  assert.equal(run(...args).status, 0);
  assert.equal(JSON.parse(read(runtime, 'package.json')).version, newer);
  assert.equal(read(root, '.codex/config.toml'), config);
});

test('a custom skill prevents a pending runtime upgrade before any files are changed', (t) => {
  const { root, runtime, run } = npxProfile(t);
  const args = ['setup', '--agent', 'cursor'];
  assert.equal(run(...args).status, 0);
  const manifest = JSON.parse(read(runtime, 'package.json'));
  write(runtime, 'package.json', JSON.stringify({ ...manifest, version: '0.1.1' }));
  write(root, '.cursor/skills/zerodep/SKILL.md', 'My custom skill');
  const config = read(root, '.cursor/mcp.json');
  const result = run(...args);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /different skill/);
  assert.equal(read(root, '.cursor/skills/zerodep/SKILL.md'), 'My custom skill');
  assert.equal(read(root, '.cursor/mcp.json'), config);
  assert.equal(JSON.parse(read(runtime, 'package.json')).version, '0.1.1');
});

test('doctor reports separate configuration and skill problems without writes or exposing settings', (t) => {
  const { root, snapshot } = profile(t);
  write(root, '.codex/config.toml', '[broken\nsecret = "private-value"');
  write(root, '.cursor/skills/zerodep/SKILL.md', 'custom-private-skill');
  const before = snapshot();
  const result = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
    cwd: root,
    env: { HOME: root, USERPROFILE: root, PATH: root },
    encoding: 'utf8'
  });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).ok, false);
  assert.match(result.stdout, /Invalid TOML/);
  assert.match(result.stdout, /SKILL\.md/);
  assert.doesNotMatch(result.stdout, /private-value|custom-private-skill/);
  assert.deepEqual(snapshot(), before);
});
