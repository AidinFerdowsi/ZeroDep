# ZeroDep

Ask your coding agent to remove an npm dependency and show that the repository still works. ZeroDep finds the callers, lets the agent edit an isolated copy, and checks the replacement against the locked original. Successful changes land as a local diff for review.

In the upstream pilots, `is-odd@3.0.1` converted its argument to a number before calling `is-number`. Replacing that check with `Number.isFinite` passed its suite. The same edit failed seven tests in `to-regex-range@4.0.0`, whose callers can pass padded strings such as `"01"`. A local helper preserved that behavior and passed the suite. Both pilots used npm-generated lockfiles and fresh installs. [is-odd pilot revision](https://github.com/jonschlinkert/is-odd/tree/a80ee0d831a8ee69f1fad5b4673491847975eb26) · [to-regex-range pilot revision](https://github.com/micromatch/to-regex-range/tree/33c39901652fa443424d9c911861d25c8ca9928b)

## Connect a coding agent

With Node 22.12 or newer, npm, and Git, run one command from any directory.

```sh
npx zerodep-agent setup
```

ZeroDep detects Codex, Claude Code, and Cursor from their settings or command-line tools. It registers a user-level MCP server and installs the ZeroDep skill for each detected agent. Restart the agent and approve the `zerodep` server if prompted. In Cursor, check MCP settings if the server is disabled.

Try asking *“Use ZeroDep to see which dependencies are easiest to remove.”* Or name a package, as in *“Use ZeroDep to replace is-number in this checkout. Preserve the behavior our callers use and apply the verified diff locally.”*

To preview changes, append `--dry-run`. To choose agents, repeat `--agent` with `codex`, `claude`, or `cursor`. Explicit selection also works before the agent's first launch.

```sh
npx zerodep-agent setup --agent codex --agent cursor --dry-run
```

| Agent | MCP settings | Skill directory |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/mcp/) | `~/.codex/config.toml` | `~/.agents/skills/zerodep` |
| [Claude Code](https://code.claude.com/docs/en/mcp#user-scope) | `~/.claude.json` | `~/.claude/skills/zerodep` |
| [Cursor](https://cursor.com/docs/context/mcp) | `~/.cursor/mcp.json` | `~/.cursor/skills/zerodep` |

Setup respects `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. It skips identical files and stops before editing if it finds invalid settings or a conflicting ZeroDep entry or skill. The `npx` command installs the server in `~/.zerodep/runtime` so clearing the npm cache won't break the connection. No dependencies are added to the project you want to inspect.

To run the latest code from GitHub, use `npx --yes github:AidinFerdowsi/ZeroDep setup`.

## Install the CLI from source

For terminal use, run these commands in a ZeroDep checkout.

```sh
npm ci
npm test
npm install --global .
zerodep --version
```

If you installed the CLI this way, use `zerodep setup` to register it. Keep the checkout in place because the MCP settings point to its executable.

## Terminal workflow

Run these commands in a single-package npm project with a lockfile.

```sh
zerodep scan
zerodep inspect is-number --prepare --json
```

`inspect --prepare` prints three absolute paths. `original` is your working directory. `baseline` and `candidate` are separate snapshots of the current files, including uncommitted changes. In Git repos the snapshots include tracked and nonignored untracked files, plus the npm lockfile. Use the candidate to add a caller-level regression test, exercise it on the original implementation, make the replacement, and update the lockfile with npm.

```sh
zerodep verify is-number --project "$candidate" --baseline "$baseline" \
  --test test/replacement.test.cjs --apply-to "$original"
```

Replace the shell variables with the paths from `inspect`. Omit `--apply-to` for a report only. Verification uses fresh installs in disposable directories. If the destination has changed, ZeroDep checks the merged result before applying it. After review you can delete the session directory reported by `inspect`.

**Verification requires at least one focused caller test**, even when the project has its own suite. Pass a new or unchanged project-relative file with `--test` and repeat the flag for more files. Each file runs separately with `node --test` on both copies. Exercise the same project entry point in both runs and check its observable behavior with `node:assert`. For example, a test for the range pilot can check padded strings.

```js
const assert = require('node:assert/strict');
const range = require('..');
assert.equal(range('01', '05'), '0[1-5]');
```

ZeroDep checks the test result and V8 coverage for assertion calls, project code, and execution of the removed dependency in the baseline test process. Empty or skipped-only tests cannot authorize a patch. Native-only packages, bundled code, and callers running in a separate process can lack this evidence and stay unverified. Review the assertions to decide whether they cover the behavior you rely on.

All three commands accept `--json`. Exit code `0` indicates success, `2` indicates a failed verification or an apply conflict, and `1` indicates invalid input or setup failure. The `mcp` command serves `scan`, `inspect`, and `verify` over stdio with structured JSON results.

## What the checks cover

- The scanner ranks direct runtime dependencies by usage, review concerns, and estimated removable lockfile locations. It reads the TypeScript syntax tree, npm scripts, configuration, and npm's resolved dependency graph. It resolves known alternatives in conditional and template imports. Unresolved imports that could load the target are reported with source locations and block verification. Framework-specific discovery and externally supplied plugins can require manual inspection.
- Verification compares the dependency trees actually installed by `npm ci` on this machine, reports remaining paths, runs the project's declared build, type-check and test scripts, and replays focused tests at the caller. A report that stops before both installs labels its dependency counts as lockfile data. Each change includes per-file added and removed line counts.
- A passing report records the actual Node version and checks performed. Check other supported runtimes when a built-in's availability matters. The verifier executes install hooks and repository scripts with the current user's permissions. Use it with trusted checkouts.

## Contributing

Run `npm ci` and `npm test`. For a missed reference or incorrect verification outcome, include the smallest caller and locked dependency that reproduce it. The pinned package fixtures cover both native substitution and a locally implemented helper.

Released under the [MIT license](LICENSE).
