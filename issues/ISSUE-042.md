# ISSUE-042 — Legacy compat: Bun 1.5 runs the legacy specifier hook for host and non-extension resolution

State: Submitted
Authorized-Work: Research-and-Reporting
Publication-Target: New-issue
External-Reference: https://github.com/can1357/oh-my-pi/issues/23416
Contribution-Priority: Medium
Root-Cause-Confidence: High
Finding-Category: Correctness
Created: 2026-12-19
Updated: 2026-12-22
Source: `upstream/main@a3e556145b`

## Root-Cause

Root-Cause [S]: `installLegacyPiSpecifierShim()` registers a process-wide `Bun.plugin` whose `onResolve` hook answers the bare `@oh-my-pi/pi-ai` root with `legacy-pi-ai-shim.ts` for every importer, and the module relies on Bun not running it for host resolution (`legacy-pi-compat.ts:31`).
Trigger [S]: Bun 1.5.0 calls a broad runtime-plugin `onResolve` for package names too (https://bun.sh/blog/release-notes/bun-v1.5.0, oven-sh/bun#44833), so host imports and host `Bun.resolveSync` calls receive extension-only answers.
Consequence [O]: the shim's own `@oh-my-pi/pi-ai` import resolves back onto the shim and empties its re-exports (`Export named 'streamSimple' not found`); ISSUE-043 recorded this consequence before it was merged here.
Dispatch [O]: a probe registering the same filter shape showed Bun 1.4.4 and 1.4.5 calling runtime `onResolve` only for package specifiers ending in a file extension (`pkg/index.js`, `pkg/sub.js`), never for `pkg`, `pkg/sub`, `Bun.resolveSync`, or CJS `require` of extensionless names; Bun 1.5.0 called it for all of them, so upstream's extensionless hooks were inert until Bun 1.5.

## Reach-and-Impact

Reach [O]: source checkouts, source-link installs, and test processes under Bun 1.5.0.
Reach [S]: npm-bundled installs and compiled binaries serve host packages through bundled virtual modules; not tested.
Impact [O]: source startup aborts with the `streamSimple` SyntaxError; the 26 legacy-compat test files drop from 179/0 (Bun 1.4.5) to 142 pass, 16 fail, 3 errors (Bun 1.5.0).
Impact [S]: upstream pins Bun 1.5.0 since `53f76b47da` (in v19.8.8) through `.bun-version` and CI; the CI result for the 26-file set was not observed.

## Evidence

- [S] `packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts:1156` maps `${CANONICAL_PI_SCOPE}/pi-ai` to `LEGACY_PI_AI_SHIM_PATH`; `resolveLegacyPiSpecifier` (`:2991`) declines only when native resolution equals its answer (`:3016`); `:3061` registers the hook; `extensions/loader.ts:66` installs it at module load.
- [S] `packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts:29` imports `streamSimple` from `@oh-my-pi/pi-ai`; `:138` is `export * from "@oh-my-pi/pi-ai"`.
- [O] `test/extensibility/legacy-pi-package-layout.test.ts` (#15208, four cases): `Bundled Pi package manifest not found for @oh-my-pi/pi-ai (resolved to …/legacy-pi-ai-shim.ts)` from `scripts/legacy-pi-virtual-module.ts:161`.
- [O] `test/extensibility/legacy-pi-ai-type-remap.test.ts` "falls back to legacy-scoped subpath peers for direct plugin imports" (#1474): `Export named 'marker' not found in module '…/packages/ai/src/registry/oauth/index.ts'`; passes alone, fails in the full file.
- [O] `test/extensibility/legacy-pi-inplace-load.test.ts` "does not rewrite sibling files outside the loaded extension's import graph" (#1674): the unrelated sibling's `@earendil-works/pi-ai` import resolves instead of rejecting.
- [O] Self-import guard on `personal@0c7fcf473b` (identical resolver code): Bun 1.5.0 → 173 pass / 6 fail, cold and warm cache; Bun 1.4.5 → 179/0; the six are the #15208, #1474, and #1674 cases above.
- [O] Extension gate on `personal` (`MOMP-BUN15-LEGACY-RESOLVE`): `resolveLegacyPiSpecifier` declines extensionless specifiers and no TypeBox root hook is registered; the 26 legacy-compat files pass 179/0 under Bun 1.4.4, 1.4.5, and 1.5.0 with cold and warm caches; the `sdk-model-selection` pair passes 299/0 and source `-p` answers under Bun 1.5.0.
- [O] Removing both extensionless hooks entirely broke `legacy-pi-canonical-require.test.ts` "keeps a plugin's canonical subpath import on the host copy, not a plugin-local install" under every Bun version, because Bun 1.4 does dispatch `@oh-my-pi/pi-ai/index.js`.
- [O] #23416 (checked 2026-12-19): `roboomp` reproduced it, labels `bug`, `cli`, `prio:p2`, `sdk`, `triaged`, and pushed fix `3205060a3f` on `upstream/farm/399f39c5/fix-bun-15-legacy-pi-resolver`; it scopes the legacy and TypeBox hooks to importers in the loaded extension graph and rewrites `legacy-pi-canonical-require.test.ts`; not yet on `upstream/main`.
- [O] A follow-up comment with the traced Bun 1.4 dispatch rule was drafted and not posted: upstream's fix already resolves the report, so it would add no maintainer-relevant fact.
- [O] `upstream/main@f98c4d9d64` (Bun 1.5.0, clean worktree, published Native 19.8.8 addon; only `crates/voice` changed since v19.8.8): the 26-file set (18 test files) gives 178 pass / 4 fail with a cold cache and twice warm; all 4 are the #15208 layout tests with the manifest error; no `streamSimple` error; the `sdk-model-selection` pair passes 298/0 and source `-p` answers.
- [S] Upstream narrowed the crash in two commits without `3205060a3f`: `53f76b47da` declines a resolution that points back at its importer, and `44b4bcb539` declines the host bundle's own imports.
- [O] Control on `personal@c23e562850` with the extension gate: the same set gives 182 pass / 0 fail with a cold cache.
- [O] On `upstream/main@f98c4d9d64` under Bun 1.5.0, `legacy-pi-package-layout.test.ts` passes 4/0 alone; its 4 cases fail with the manifest error when the same `bun test` process also loads any one of `custom-tool-loader`, `extension-loader-graph-read-dedup`, `move-project-scope`, or `plugin-extensions-discovery` (`.test.ts`).
- [S] `scripts/legacy-pi-virtual-module.ts` serves only `scripts/bundle-dist.ts` and `scripts/compile-binary.ts`, which do not install the shim, so the remaining failures are confined to shared processes; no production path was found.
- [O] CI run 50905531796 for `v19.8.8@70577af357` ran Bun 1.5.0 and passed all 135 coding-agent unit chunks of 10 files; [A] the chunks keep these files apart; the chunk assignment was not checked.
- [O] `3205060a3f` no longer cherry-picks onto `f98c4d9d64`: it conflicts in `legacy-pi-compat.ts` (header comment, first guard of `resolveLegacyPiSpecifier`) and in `legacy-pi-inplace-load.test.ts` (upstream rewrote the sibling-graph test).
- [O] Resolved locally (keep the `import.meta.path` gate, then `isExtensionGraphImporter`; branch header comment; `main`'s test): the 18 legacy-compat test files give 183/0 in one process under Bun 1.5.0 cold and twice warm and under Bun 1.4.5; the `sdk-model-selection` pair gives 298/0; source `-p` answers.
- [O] Probe on `upstream/main@f98c4d9d64` under Bun 1.5.0 after `installLegacyPiSpecifierShim()`: from a non-extension file, `Bun.resolveSync("@oh-my-pi/pi-ai")` returns `legacy-pi-ai-shim.ts`, and a project with its own `node_modules/typebox` resolves and imports `typebox` as `legacy-typebox.ts` (exports `Type`, `default`); on `personal@8a5ab779e7` both resolve natively.
- [O] Follow-up comment posted on 2026-12-22 with the approved text unchanged: https://github.com/can1357/oh-my-pi/issues/23416#issuecomment-7930317222

## Bug-Reproduction

Environment: clean worktree of `upstream/main@a3e556145b`, Linux x64 (Ubuntu 24.04), `bun install --frozen-lockfile`, native addon copied from `personal` (no `crates/` change since `228372bd48`), Bun 1.5.0 (`9749a871a`) and Bun 1.4.5, `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`.
Reproduction: `bun packages/coding-agent/src/cli.ts -p --no-session "Reply with: OK"`; `bun test packages/coding-agent/test/sdk-model-selection.test.ts packages/coding-agent/test/agent-session-retry-fallback.test.ts`; `bun test` on the 26 legacy-compat files.
Actual [O]: Bun 1.5.0 → CLI `streamSimple` SyntaxError; pair 90 pass / 1 fail; set 142 pass / 16 fail / 3 errors (10 × `streamSimple`, 4 × manifest error). Bun 1.4.5 → pair 294/0; set 179/0.
Expected: equal results under both Bun versions.

## Prior-Art

Coverage: upstream issues and PRs searched for `Bun 1.5`, `bun 1.5.0`, `legacy-pi-ai-shim`, `Export named not found shim`, `onResolve legacy`, `15208`, and `1474 subpath`; Bun 1.5.0 release notes read; checked=2026-12-19.
Gaps: Bun sources for oven-sh/bun#44833 not read.

- [#15208](https://github.com/can1357/oh-my-pi/issues/15208), [#18733](https://github.com/can1357/oh-my-pi/pull/18733) — Closed npm-layout collection issue and its merged fix; the failing cases pin that fix, not this trigger.
- [#1474](https://github.com/can1357/oh-my-pi/issues/1474) — Closed compiled-binary legacy-scope issue; its fallback case now fails under Bun 1.5.0.
- ISSUE-043 (archived, Superseded) — the self-import consequence and its guard.

Contribution fit: no thread owned Bun 1.5 compatibility; `CONTRIBUTING.md` routes reports without own implementation to issues.

## Proposed-Change

Restore Bun 1.4 dispatch: let `resolveLegacyPiSpecifier` decline package specifiers without a file extension and drop the TypeBox root hook, whose exact extensionless filter never fired before Bun 1.5.
The fork carries this as `MOMP-BUN15-LEGACY-RESOLVE`; the earlier self-import guard is superseded by it.

## Scope-and-Constraints

- Preserve: extension source rewriting, legacy-scoped peers, the #12293 native-resolution decline, and bundled virtual-module serving.
- Risk: Bun's exact extension rule is inferred from probed `.js` subpaths; `path.extname` also treats dotted segments such as `pkg/v1.2` as extension-bearing.
- Exclude: Bun version policy for CI.

## Verification

- The 26 legacy-compat test files pass under Bun 1.5.0 with cold and warm caches and stay at 179/0 under Bun 1.4.5.
- Source startup under Bun 1.5.0 with a cold cache answers `-p`.

## Publication-Blockers

None.

## Next-Action

Summary: Await upstream fix merge
Action: When `3205060a3f` or its successor reaches `upstream/main`, verify the 26-file set there under Bun 1.5.0, replace `MOMP-BUN15-LEGACY-RESOLVE` with the upstream owner, and archive this record as Fixed-Elsewhere.
Done-When: The fork delta is removed and upstream passes the 26-file set, including the four #15208 layout tests, under Bun 1.5.0.

## Publication-Draft

Target: New issue in `can1357/oh-my-pi`, bug-report form order, no labels; approved by the user on 2026-12-19.
Title: Bun 1.5: legacy pi resolver hook now handles host imports; source startup fails with `Export named 'streamSimple' not found`

````markdown
### Description

Under Bun 1.5.0, omp started from a source checkout fails at startup with `SyntaxError: Export named 'streamSimple' not found in module '…/legacy-pi-ai-shim.ts'`.

Bun 1.5.0 changed runtime plugins: an `onResolve` hook with a broad filter is now also called for package names ([release notes](https://bun.sh/blog/release-notes/bun-v1.5.0), oven-sh/bun#44833). `installLegacyPiSpecifierShim()` registers a process-wide `Bun.plugin` when [`extensions/loader.ts`](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/src/extensibility/extensions/loader.ts#L66) loads, and [`resolveLegacyPiSpecifier`](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts#L2991) answers the bare `@oh-my-pi/pi-ai` root with `legacy-pi-ai-shim.ts` for every importer ([L1156](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts#L1156)). Host imports now go through that hook as well, including the shim's own `import { streamSimple } from "@oh-my-pi/pi-ai"` and `export * from "@oh-my-pi/pi-ai"` ([L29](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts#L29), [L138](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts#L138)). Those resolve back onto the shim, so its re-exports are empty. The comment at [legacy-pi-compat.ts L31](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts#L31) records the earlier assumption that `onResolve` does not fire for these imports.

CI pins Bun 1.4.5, so this does not show up there yet. npm-bundled installs and compiled binaries serve host packages through `omp-legacy-pi-bundled:` virtual modules; I did not test them.

### Steps to Reproduce

On `main` at a3e556145b, Linux x64, after `bun install --frozen-lockfile`, with `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`:

1. `bun packages/coding-agent/src/cli.ts -p --no-session "Reply with: OK"`
2. `bun test packages/coding-agent/test/sdk-model-selection.test.ts packages/coding-agent/test/agent-session-retry-fallback.test.ts`
3. `bun test` on the 26 files under `packages/coding-agent/test` that reference `legacy-pi-compat`, `legacy-pi-ai-shim`, or `installLegacyPiSpecifierShim`

| Bun | Step 1 | Step 2 | Step 3 |
| --- | --- | --- | --- |
| 1.4.5 | not run | 294 pass, 0 fail | 179 pass, 0 fail |
| 1.5.0 | `streamSimple` SyntaxError | 90 pass, 1 fail (`streamSimple` SyntaxError) | 142 pass, 16 fail, 3 errors |

With a warm transpiler cache, steps 1 and 2 fail intermittently.

### Expected Behavior

Source startup and the legacy-compat tests behave as under Bun 1.4.5: host imports of `@oh-my-pi/pi-ai` resolve to the pi-ai package, and only legacy extension graphs receive the shim.

### Error Output

```shell
SyntaxError: Export named 'streamSimple' not found in module '…/packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts'.
error: Bundled Pi package manifest not found for @oh-my-pi/pi-ai (resolved to …/packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts)
```

In step 3 under Bun 1.5.0, the first message appears 10 times and the second 4 times (the #15208 layout tests: [`scripts/legacy-pi-virtual-module.ts` L161](https://github.com/can1357/oh-my-pi/blob/a3e556145b/packages/coding-agent/scripts/legacy-pi-virtual-module.ts#L161) gets the shim from host resolution).

### Platform

Linux

### omp version

omp/19.8.2 (source checkout at a3e556145b)

### Bun version

1.5.0 (9749a871a); control: 1.4.5

### Area

Extensions / Plugins

### Additional context

A guard alone does not look sufficient. Declining a resolution that points back at its importer in `resolveLegacyPiSpecifier` (`if (resolved?.path === args.importer) return undefined;`) removes the startup crash, and step 3 then goes to 173 pass, 6 fail under Bun 1.5.0 (still 179/0 under 1.4.5). I measured this on a fork branch with identical resolver code. The six remaining failures also receive host or shim answers:

- 4 × #15208 layout tests: the manifest error above.
- "falls back to legacy-scoped subpath peers for direct plugin imports" (#1474): `Export named 'marker' not found in module '…/packages/ai/src/registry/oauth/index.ts'`.
- "does not rewrite sibling files outside the loaded extension's import graph" (#1674): the unrelated sibling's `@earendil-works/pi-ai` import resolves instead of rejecting.

Restricting the package-root overrides to extension importers may be the more complete direction. I have not verified it.

Would you rather have the hook decline host importers, or keep source checkouts on Bun 1.4.x until the resolver is adapted?

I searched issues and pull requests for "Bun 1.5", "legacy-pi-ai-shim", "onResolve", and the error text. #1474 and #15208 (both closed) cover other resolution paths, and I found no duplicate. I am reporting this finding only and am not currently proposing a pull request.

### Disclosure

Investigated thoroughly with Claude Opus 5.5 (medium reasoning effort), using [Oh My Pi](https://github.com/can1357/oh-my-pi) as the agent framework.

This report is not generic or unreviewed AI-generated output. Its claims were checked against the cited evidence, and it includes the relevant detail intended to help maintainers resolve the issue.

If reports like this are not useful to the project, please let me know and I will refrain from submitting similar ones. My intent is to help without wasting maintainer time or energy or discouraging their work.

Thank you for your work.
````

Comment target: Existing issue comment on https://github.com/can1357/oh-my-pi/issues/23416; approved by the user on 2026-12-22 and posted unchanged as https://github.com/can1357/oh-my-pi/issues/23416#issuecomment-7930317222.

````markdown
Follow-up on `main` at [f98c4d9d64](https://github.com/can1357/oh-my-pi/commit/f98c4d9d64), Linux x64, Bun 1.5.0, `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`.

Source startup is fixed on `main`. With 53f76b47da and 44b4bcb539, `bun packages/coding-agent/src/cli.ts -p --no-session "Reply with: OK"` answers, and `sdk-model-selection` plus `agent-session-retry-fallback` pass 298/0.

The resolver hook still answers host resolution in a shared process. `legacy-pi-package-layout.test.ts` (#15208) passes 4/0 on its own. All four cases fail with the manifest error from the report when the same `bun test` process also loads any one of these files:

- `custom-tool-loader.test.ts`
- `extension-loader-graph-read-dedup.test.ts`
- `move-project-scope.test.ts`
- `plugin-extensions-discovery.test.ts`

The 18 test files among the 26 files from step 3 give 178 pass, 4 fail in one process. CI for v19.8.8 ran on Bun 1.5.0 and passed. I assume its 10-file chunks keep these files apart, but I did not check the chunk assignment.

3205060a3f no longer cherry-picks cleanly onto `main`. It conflicts with 53f76b47da and 44b4bcb539 in `legacy-pi-compat.ts` (the header comment and the first guard in `resolveLegacyPiSpecifier`). It also conflicts with `main`'s rewrite of "does not rewrite sibling files outside the loaded extension's import graph" in `legacy-pi-inplace-load.test.ts`. I resolved it locally by keeping the `import.meta.path` gate followed by the branch's `isExtensionGraphImporter` check, taking the branch's header comment, and keeping `main`'s version of that test:

| Check | Bun 1.5.0 | Bun 1.4.5 |
| --- | --- | --- |
| 18 legacy-compat test files, one process | 183 pass, 0 fail (cold, then twice warm) | 183 pass, 0 fail |
| `sdk-model-selection` + `agent-session-retry-fallback` | 298 pass, 0 fail | not run |
| source `-p` | answers | not run |

I did not run the full suite, so this does not show which of the 21 failing chunks from the PR gate also fail on clean `main`.

### Disclosure

Investigated thoroughly with Claude Opus 5.5 (medium reasoning effort), using [Oh My Pi](https://github.com/can1357/oh-my-pi) as the agent framework.

This report is not generic or unreviewed AI-generated output. Its claims were checked against the cited evidence, and it includes the relevant detail intended to help maintainers resolve the issue.

If reports like this are not useful to the project, please let me know and I will refrain from submitting similar ones. My intent is to help without wasting maintainer time or energy or discouraging their work.

Thank you for your work.
````
