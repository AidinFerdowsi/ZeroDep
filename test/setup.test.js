import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cli, read, write } from './fixture.js';

const skill = fs.readFileSync(new URL('../skills/zerodep/SKILL.md', import.meta.url), 'utf8');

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
