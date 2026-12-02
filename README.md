# ZeroDep

Ask your coding agent to remove an npm dependency and show that the repository still works. ZeroDep finds the callers, lets the agent edit an isolated copy, and checks the replacement against the locked original. Successful changes land as a local diff for review.

In the upstream pilots, `is-odd@3.0.1` converted its argument to a number before calling `is-number`. Replacing that check with `Number.isFinite` passed its suite. The same edit failed seven tests in `to-regex-range@4.0.0`, whose callers can pass padded strings such as `"01"`. A local helper preserved that behavior and passed the suite. Both pilots used npm-generated lockfiles and fresh installs. [is-odd pilot revision](https://github.com/jonschlinkert/is-odd/tree/a80ee0d831a8ee69f1fad5b4673491847975eb26) · [to-regex-range pilot revision](https://github.com/micromatch/to-regex-range/tree/33c39901652fa443424d9c911861d25c8ca9928b)

## Install from source

Use Node 22.12 or newer, npm, and Git. Run these commands in this checkout.

```sh
npm ci
npm test
npm install --global .
zerodep --version
```

Install once on the developer machine. ZeroDep's parser and MCP SDK live with the tool.

## Connect a coding agent

With the CLI on your path, run the commands for your agent. Restart the agent after setup.

**Codex**

```sh
codex mcp add zerodep -- zerodep mcp
mkdir -p "$HOME/.agents/skills"
cp -R "$(npm root -g)/zerodep-agent/skills/zerodep" "$HOME/.agents/skills/"
```

**Claude Code**

```sh
claude mcp add --scope user zerodep -- zerodep mcp
mkdir -p "$HOME/.claude/skills"
cp -R "$(npm root -g)/zerodep-agent/skills/zerodep" "$HOME/.claude/skills/"
```

Try asking *“Use ZeroDep to see which dependencies are easiest to remove.”* Or name a package, as in *“Use ZeroDep to replace is-number in this checkout. Preserve the behavior our callers use and apply the verified diff locally.”*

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

Replace the shell variables with the paths from `inspect`. Each `--test` takes a project-relative file runnable with `node --test`. Focused tests are replayed against both copies. Existing projects with an npm test suite can also run `verify` using that suite. Omit `--apply-to` for a report only. Verification uses fresh installs in disposable directories. If the destination has changed, ZeroDep checks the merged result before applying it. After review you can delete the session directory reported by `inspect`.

All three commands accept `--json`. Exit code `0` indicates success, `2` indicates a failed verification or an apply conflict, and `1` indicates invalid input or setup failure. The `mcp` command serves `scan`, `inspect`, and `verify` over stdio with structured JSON results.

## What the checks cover

- The scanner ranks direct runtime dependencies by usage, review concerns, and estimated removable lockfile locations. It reads the TypeScript syntax tree, npm scripts, configuration, and npm's resolved dependency graph. Computed imports are reported with source locations. Framework-specific discovery and externally supplied plugins can require manual inspection.
- Verification compares the dependency trees actually installed by `npm ci` on this machine, reports remaining paths, runs the project's declared build, type-check and test scripts, and replays focused tests at the caller. A report that stops before both installs labels its dependency counts as lockfile data. Each change includes per-file added and removed line counts.
- A passing report records the actual Node version and checks performed. Check other supported runtimes when a built-in's availability matters. The verifier executes install hooks and repository scripts with the current user's permissions. Use it with trusted checkouts.

## Contributing

Run `npm ci` and `npm test`. For a missed reference or incorrect verification outcome, include the smallest caller and locked dependency that reproduce it. The pinned package fixtures cover both native substitution and a locally implemented helper.

Released under the [MIT license](LICENSE).
