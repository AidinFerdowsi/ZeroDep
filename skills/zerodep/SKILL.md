---
name: zerodep
description: Inspect direct npm dependencies in a JavaScript or TypeScript repository and replace the behavior the repository uses with a verified local change.
---

# ZeroDep

Use the local ZeroDep MCP tools or the `zerodep` CLI. Both produce the same evidence. Pass absolute project paths to MCP.

For a dependency review, run `scan`. Rank opportunities by the behavior the maintainer would own, the files involved, and the lockfile entries that would disappear. An unresolved import, a public re-export, or a plugin convention warrants inspecting the caller.

When a developer requests a replacement, use this workflow.

1. Run `inspect` for the named package with `prepare: true` (CLI `zerodep inspect PACKAGE --prepare --json`). It returns `original`, `baseline`, and `candidate` paths. Keep the baseline pristine. Work in the candidate.
2. Read the reported callers, the locked package's behavior, and the supported Node range. Add a self-contained test file in the candidate or use an unchanged existing file. Exercise the project entry point that uses the dependency in the test process. Use `node:assert/strict` to check representative inputs, errors, and meaningful edge cases. Run it with the original dependency installed before editing. The verifier requires a focused test even when the project has a suite and replays the same file against both versions.
3. Use an available built-in or an existing project helper when it preserves that behavior across the supported runtimes. Otherwise implement the narrow behavior locally, following the project's style. If the maintenance or compatibility cost is too high, explain the concrete reason to keep the package.
4. Update the references and run `npm uninstall PACKAGE --package-lock-only --ignore-scripts` in the candidate. Verify using `project: candidate`, `baseline`, `package`, and `tests: [relativeTestPath]`. For a requested local edit, also set `applyTo: original`. In the CLI, run the following command.

   ```sh
   zerodep verify PACKAGE --project "$candidate" --baseline "$baseline" --test test/replacement.test.cjs --apply-to "$original"
   ```

The verifier runs the project's install, build and test scripts in disposable copies. Use it with projects the developer trusts. Report the actual check results, the remaining dependency paths, and the code the project now owns. On a failing check, use its output to correct the candidate and retry. On a conflict, prepare a fresh snapshot of the current files and reconcile the change before reapplying. Remove the temporary session when its candidate is no longer needed.
