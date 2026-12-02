import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cli, fixture, focused, oddTest, replace, uninstall, write } from './fixture.js';

test('CLI JSON and MCP tools return the same analysis and verification through stdio', async (t) => {
  const root = fixture(t);
  const client = new Client({ name: 'zerodep-test', version: '1' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], stderr: 'pipe' })
  );
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [
    'inspect',
    'scan',
    'verify'
  ]);
  for (const [name, args] of [
    ['scan', {}],
    ['inspect', { package: 'is-number' }]
  ]) {
    const resp = await client.callTool({ name, arguments: { project: root, ...args } });
    const stdout = execFileSync(
      process.execPath,
      [cli, name, ...Object.values(args), '--project', root, '--json'],
      { encoding: 'utf8' }
    );
    assert.deepEqual(resp.structuredContent, JSON.parse(stdout));
  }
  const prepared = await client.callTool({
    name: 'inspect',
    arguments: { project: root, package: 'is-number', prepare: true }
  });
  const { baseline, candidate, session } = prepared.structuredContent.workspace;
  t.after(() => fs.rmSync(session, { recursive: true, force: true }));
  const bad = spawnSync(
    process.execPath,
    [cli, 'verify', 'is-number', '--project', candidate, '--baseline', baseline, '--json'],
    { encoding: 'utf8' }
  );
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).status, 'unverified');
  const mcpBad = await client.callTool({
    name: 'verify',
    arguments: { project: candidate, baseline, package: 'is-number' }
  });
  assert.equal(mcpBad.isError, true);
  replace(candidate, 'const isNumber = Number.isFinite;');
  uninstall(candidate);
  write(candidate, focused, oddTest);
  const good = await client.callTool({
    name: 'verify',
    arguments: { project: candidate, baseline, package: 'is-number', tests: [focused] }
  });
  assert.equal(good.structuredContent.status, 'verified', JSON.stringify(good));
  const cliGood = execFileSync(
    process.execPath,
    [cli, 'verify', 'is-number', '--project', candidate, '--baseline', baseline, '--test', focused, '--json'],
    { encoding: 'utf8' }
  );
  assert.deepEqual(JSON.parse(cliGood), good.structuredContent);
  const invalid = spawnSync(process.execPath, [cli, 'inspect', 'absent', '--project', root, '--json'], {
    encoding: 'utf8'
  });
  assert.equal(invalid.status, 1);
  assert.match(JSON.parse(invalid.stdout).error, /direct runtime/);
});
