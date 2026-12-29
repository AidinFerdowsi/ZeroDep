# ZeroDep

Ask your coding agent to remove an npm dependency and show that the repository still works. ZeroDep finds the callers, lets the agent edit an isolated copy, and checks the replacement against the locked original. Successful changes land as a local diff for review.

In [five open-source projects](#benchmarks), ZeroDep verified three dependency removals. Focused tests and import analysis caught problems in two more patches that passed their projects' test suites.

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

### Upgrade and check your installation

For an existing `npx` installation, preview the update, install it, then check the result.

```sh
npx zerodep-agent@latest setup --dry-run
npx zerodep-agent@latest setup
npx zerodep-agent@latest doctor
```

Setup compares the installed MCP runtime with the CLI version. It checks that the new server loads before switching versions, leaves a newer runtime in place, and preserves existing agent settings. A conflicting server or customized skill stops setup before the upgrade. Restart your agents after an update.

`zerodep doctor` checks Node, npm and Git availability, MCP registrations, skills, and the managed runtime version without editing files or launching configured commands. Use `--agent codex`, `--agent claude`, or `--agent cursor` to narrow the checks. Add `--json` for a machine-readable report. The command exits with `0` when all checks pass and `1` on a problem.

## Benchmarks

ZeroDep 0.1.0 scanned 43 direct runtime dependency declarations across the five revisions below. We picked one small dependency per project and tried seven patches. The table shows the best result for each project. These results apply to the tested callers and inputs. The three verified patches passed on Node 22.12.0 and 25.4.0.

| Project | Dependency | Replacement | Result | Upstream | Focused | Installed |
| --- | --- | --- | --- | ---: | ---: | ---: |
| [http-errors](https://github.com/jshttp/http-errors/tree/814207e1f69eab337d82794c8f4e552805d02047) | `inherits@2.0.4` | `util.inherits` | Verified | 52 | 43/43 | 5 → 4 |
| [Router](https://github.com/pillarjs/router/tree/d4f4d863778a4db895b71c55aa8c26d45f61cf03) | `is-promise@4.0.0` | Check for a callable `then` | Verified | 884 | 14/14 | 6 → 5 |
| [CORS](https://github.com/expressjs/cors/tree/5317ebe670db2aaebc1d496eb5d33493deefb3ed) | `object-assign@4.1.1` | `Object.assign` with a fallback | Verified | 49 | 4/4 | 2 → 1 |
| [CLIUI](https://github.com/yargs/cliui/tree/51eeb021f05c3af639147e4dbab7787fb745bd71) | `strip-ansi@7.2.0` | `util.stripVTControlCharacters` | Failed | 26 | 7/8 | 6 → 6 |
| [Express](https://github.com/expressjs/express/tree/df1d3f5ff2cc0496689fa393beaefd8ae6ba0afe) | `merge-descriptors@2.0.0` | Native property descriptors | Unverified | 1,302 | 3/3 | 67 → 66 |

Test counts come from independent runs on the patched copies with Node 25.4.0. Upstream pass counts matched the originals. One additional http-errors test was pending on both sides. Installed counts compare production package locations in the original and patched copies after `npm ci --omit=dev --ignore-scripts`, excluding the project itself. CLIUI supplied its lockfile. npm generated the other four in temporary checkouts.

- **Router and CORS** needed helpers. Router lost support for third-party thenables with `util.types.isPromise`, causing 14 upstream failures. CORS needed a fallback when a focused test simulated an unavailable `Object.assign`. We did not test legacy Node releases.
- **CLIUI** measured zero leading spaces instead of two after a terminal title containing spaces. The direct removal also left `strip-ansi` installed through `string-width`.
- **Express** went from three unresolved imports to one when we reran the trial with the updated scanner on both Node versions. ZeroDep stopped before running tests because the [view loader](https://github.com/expressjs/express/blob/df1d3f5ff2cc0496689fa393beaefd8ae6ba0afe/lib/view.js#L76-L84) accepts runtime module names. Both copies passed the independent tests above. An extra probe using `app.render('sample.merge-descriptors', callback)` changed the error from “does not provide a view engine” to `MODULE_NOT_FOUND` after removal.

### Why the caller matters

Two earlier trials replaced `is-number`. [`is-odd@3.0.1`](https://github.com/jonschlinkert/is-odd/tree/a80ee0d831a8ee69f1fad5b4673491847975eb26) converted its argument to a number first, so `Number.isFinite` passed its suite. The same edit failed seven tests in [`to-regex-range@4.0.0`](https://github.com/micromatch/to-regex-range/tree/33c39901652fa443424d9c911861d25c8ca9928b), whose callers can pass padded strings such as `"01"`. A local helper preserved that behavior and passed the suite. Both trials used npm-generated lockfiles and fresh installs.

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

- The scanner ranks direct runtime dependencies by usage, review concerns, and estimated removable lockfile locations. It reads the TypeScript syntax tree, npm scripts, and configuration. ZeroDep runs `npm query` offline to read the lockfile during scans and the installed tree after `npm ci`. Keep npm on the agent's `PATH`.
- For dynamic imports and `require`, the scanner follows conditional expressions, templates, unchanged local variables, arguments passed directly to local function declarations, and Node's `path.join`. Unresolved imports that could load the target are reported with source locations and block verification. Framework-specific discovery and externally supplied plugins can require manual inspection.
- Verification compares the dependency trees actually installed by `npm ci` on this machine, reports remaining paths, runs the project's declared build, type-check and test scripts, and replays focused tests at the caller. A report that stops before both installs labels its dependency counts as lockfile data. Each change includes per-file added and removed line counts.
- A passing report records the actual Node version and checks performed. Check other supported runtimes when a built-in's availability matters. The verifier executes install hooks and repository scripts with the current user's permissions. Use it with trusted checkouts.

## Contributing

Run `npm ci` and `npm test`. For a missed reference or incorrect verification outcome, include the smallest caller and locked dependency that reproduce it. The pinned package fixtures cover both native substitution and a locally implemented helper.

Released under the [MIT license](LICENSE).
