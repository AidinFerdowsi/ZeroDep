#!/usr/bin/env node
import { parseArgs } from 'node:util';
import metadata from '../package.json' with { type: 'json' };

const usage = `ZeroDep — verify replacements for npm dependencies

  zerodep setup [--agent codex|claude|cursor ...] [--dry-run] [--json]
  zerodep doctor [--agent codex|claude|cursor ...] [--json]
  zerodep scan [--project DIR] [--json]
  zerodep inspect PACKAGE [--prepare] [--project DIR] [--json]
  zerodep verify PACKAGE --baseline DIR --test FILE [--test FILE ...] [--project CANDIDATE] [--apply-to DIR] [--json]
  zerodep mcp

setup installs skills and installs or upgrades the managed MCP server for detected agents.
doctor checks the runtime, agent settings and skills without writing files.
Repeat --agent to choose specific agents for setup or doctor.
--prepare makes isolated baseline and candidate copies of your current files.
--test takes a project-relative Node caller test using node:assert. Verification requires at least one.
verify runs npm ci and project scripts in disposable copies. Use it on trusted projects.
Exit codes: 0 success, 1 usage, setup or doctor error, 2 unverified change or conflict.`;

const [command, ...argv] = process.argv.slice(2);
let json = false;
try {
  if (!command || ['-h', '--help', 'help'].includes(command) || argv.includes('--help')) console.log(usage);
  else if (command === '--version' || command === '-V') console.log(metadata.version);
  else if (command === 'mcp' && !argv.length) await (await import('../src/mcp.js')).serve();
  else if (command === 'setup' || command === 'doctor') {
    const { values } = parseArgs({
      args: argv,
      options: {
        agent: { type: 'string', multiple: true },
        ...(command === 'setup' ? { 'dry-run': { type: 'boolean' } } : {}),
        json: { type: 'boolean' }
      }
    });
    const { setup, doctor } = await import('../src/setup.js');
    const report = command === 'doctor' ? doctor(values.agent) : setup(values.agent, values['dry-run']);
    if (command === 'doctor' && !report.ok) process.exitCode = 1;
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else if (command === 'doctor') {
      console.log('ZeroDep ' + report.version);
      for (const { name, ok, detail } of report.checks)
        console.log((ok ? 'OK' : 'FAIL') + '  ' + name + '  ' + detail);
    } else {
      for (const { agent, path, changed, previousVersion, targetVersion } of report.files) {
        const action = changed ? (report.dryRun ? 'would update' : 'updated') : 'unchanged';
        const upgrade = previousVersion && changed ? '  ' + previousVersion + ' → ' + targetVersion : '';
        console.log(agent + '  ' + action + upgrade + '  ' + path);
      }
      if (!report.dryRun) console.log('Restart your agent and enable the zerodep MCP server if prompted.');
    }
  } else {
    if (!['scan', 'inspect', 'verify'].includes(command))
      throw new Error('Unknown command. See zerodep --help.');
    const options = { project: { type: 'string', default: '.' }, json: { type: 'boolean' } };
    if (command === 'inspect') options.prepare = { type: 'boolean' };
    if (command === 'verify')
      Object.assign(options, {
        baseline: { type: 'string' },
        test: { type: 'string', multiple: true },
        'apply-to': { type: 'string' }
      });
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
    json = values.json;
    if (positionals.length !== (command === 'scan' ? 0 : 1))
      throw new Error('Unexpected argument count. See zerodep --help.');
    const name = positionals[0];
    const report =
      command === 'verify'
        ? await (
            await import('../src/verify.js')
          ).verify(values.project, name, {
            baseline: values.baseline,
            tests: values.test,
            applyTo: values['apply-to']
          })
        : await (await import('../src/analyze.js')).analyze(values.project, name, values.prepare);
    console.log(
      json ? JSON.stringify(report, null, 2) : (await import('../src/display.js')).display(command, report)
    );
    if (report.status && report.status !== 'verified') process.exitCode = 2;
  }
} catch (error) {
  if (json || argv.includes('--json')) console.log(JSON.stringify({ error: error.message }));
  else console.error('zerodep: ' + error.message);
  process.exitCode = 1;
}
