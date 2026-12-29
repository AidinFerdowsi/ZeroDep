import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import metadata from '../package.json' with { type: 'json' };
import { analyze } from './analyze.js';
import { verify } from './verify.js';

export async function serve() {
  const server = new McpServer({ name: 'zerodep', version: metadata.version });
  const project = z.string().describe('Absolute path to the npm project, or to the candidate for verify.');
  const pkg = z.string().min(1).describe('Direct runtime package name as declared in the baseline.');
  function register(name, description, inputSchema, operation, annotations) {
    server.registerTool(name, { description, inputSchema, annotations }, async (input) => {
      const report = await operation(input);
      return {
        structuredContent: report,
        content: [{ type: 'text', text: JSON.stringify(report) }],
        ...(report.status && report.status !== 'verified' ? { isError: true } : {})
      };
    });
  }
  register(
    'scan',
    'Rank direct npm dependencies using their references and locked dependency graph.',
    { project },
    (a) => analyze(a.project),
    { readOnlyHint: true }
  );
  register(
    'inspect',
    'Inspect a specific dependency. Set prepare to create temporary baseline and candidate copies for editing.',
    { project, package: pkg, prepare: z.boolean().optional() },
    (a) => analyze(a.project, a.package, a.prepare)
  );
  register(
    'verify',
    'Run npm install scripts and repository checks in disposable copies of a trusted project. Optionally apply the verified patch locally.',
    {
      project,
      package: pkg,
      baseline: z.string(),
      tests: z
        .array(z.string())
        .min(1)
        .describe(
          'Project-relative Node tests required for verification and apply. Use node:assert on caller behavior.'
        ),
      applyTo: z.string().optional().describe('Original working directory to receive the verified diff.')
    },
    (a) => verify(a.project, a.package, a)
  );
  await server.connect(new StdioServerTransport());
}
