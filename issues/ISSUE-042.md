# ISSUE-042 — Legacy compat: Bun 1.5 runs the legacy specifier hook for host and non-extension resolution

State: Investigating
Authorized-Work: Not-Selected
Publication-Target: Not-Selected
External-Reference: Not published.
Contribution-Priority: Medium
Root-Cause-Confidence: Medium
Finding-Category: Correctness
Created: 2026-12-19
Updated: 2026-12-19
Source: `upstream/main@f65d3e87e8`

## Root-Cause

Root-Cause [S]: `installLegacyPiSpecifierShim()` registers a process-wide `Bun.plugin` whose `onResolve` hook remaps every `file`-namespace `@(scope)/pi-*` specifier, and the module relies on Bun not running it for transitive or host resolution (`legacy-pi-compat.ts:31`).
Trigger [O]: Bun 1.5.0 runs the hook for host `Bun.resolveSync` calls and plain `import()` graphs after installation, so host code and non-extension files receive extension-only answers.
Boundary [A]: the three failure groups below share this trigger; whether one host-importer rule fixes all of them is not yet proven.

## Reach-and-Impact

Reach [O]: source checkouts, source-link installs, and test processes under Bun 1.5.0; cold and warm transpiler caches fail alike.
Reach [S]: npm-bundled installs and compiled binaries serve host packages through bundled virtual modules; runtime impact there was not measured.
Impact [O]: six legacy-compat tests fail under Bun 1.5.0 and pass under Bun 1.4.5 (with ISSUE-043's guard applied: 173 pass / 6 fail vs 179 pass / 0 fail).
Impact [A]: upstream CI pins Bun 1.4.5, so the failures surface only when CI or contributors move to Bun 1.5.

## Evidence

- [O] `test/extensibility/legacy-pi-package-layout.test.ts` (#15208, four cases): `Bundled Pi package manifest not found for @oh-my-pi/pi-ai (resolved to …/src/extensibility/legacy-pi-ai-shim.ts)`; `scripts/legacy-pi-virtual-module.ts:161` receives the shim from host resolution instead of the pi-ai entry.
- [O] `test/extensibility/legacy-pi-ai-type-remap.test.ts` "falls back to legacy-scoped subpath peers for direct plugin imports" (#1474): `Export named 'marker' not found in module '…/packages/ai/src/registry/oauth/index.ts'`; the host entry answers where the legacy-scoped peer should; the case passes alone and fails in the full file.
- [O] `test/extensibility/legacy-pi-inplace-load.test.ts` "does not rewrite sibling files outside the loaded extension's import graph" (#1674): the unrelated sibling's `@earendil-works/pi-ai` import resolves instead of rejecting.
- [S] `packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts:3061` registers the hook; `extensions/loader.ts:66` runs it at module load.

## Bug-Reproduction

Environment: `personal@0c7fcf473b` (upstream v19.8.2 base plus the ISSUE-043 guard), Bun 1.5.0 (`9749a871a`) and Bun 1.4.5, Ubuntu 24.04.
Reproduction: run the 26 test files under `packages/coding-agent/test` that reference `legacy-pi-compat`, `legacy-pi-ai-shim`, or `installLegacyPiSpecifierShim`, with `bun test … --timeout 60000`.
Actual [O]: Bun 1.5.0 → 173 pass / 6 fail (cold and warm cache); Bun 1.4.5 → 179 pass / 0 fail.
Expected: equal results under both Bun versions.

## Prior-Art

Coverage: upstream issues and PRs searched for `Bun 1.5`, `bun 1.5.0`, `onResolve legacy`, `15208`, and `1474 subpath`; checked=2026-12-19.
Gaps: Bun 1.5.0 release notes for the `onResolve` scope change were not read.

- [#15208](https://github.com/can1357/oh-my-pi/issues/15208), [#18733](https://github.com/can1357/oh-my-pi/pull/18733) — Closed npm-layout collection issue and its merged fix; the failing cases pin that fix, not this trigger.
- [#1474](https://github.com/can1357/oh-my-pi/issues/1474) — Closed compiled-binary legacy-scope issue; its fallback case now fails under Bun 1.5.0.
- ISSUE-043 — Same trigger; the shim self-import case has a verified guard.

Contribution fit: no thread owns Bun 1.5 compatibility; a new issue fits once the mechanism per failure group is confirmed.

## Proposed-Change

Restrict package-root overrides to extension importers: decline the hook when the importer is a host module, restoring the Bun 1.4.5 resolution semantics.
Confirm per failure group that this rule fixes it before choosing the final shape.

## Scope-and-Constraints

- Preserve: extension source rewriting, legacy-scoped peers, the #12293 native-resolution decline, and bundled virtual-module serving.
- Risk: in-repo test fixtures live inside the host package tree, so a path-based host check must not swallow their legacy resolution.
- Exclude: Bun version policy for CI.

## Verification

- The 26 legacy-compat test files pass under Bun 1.5.0 with cold and warm caches and stay at 179/0 under Bun 1.4.5.

## Publication-Blockers

- The failure mechanism of the #1474 and #1674 cases is inferred from their errors, not traced.
- Bun 1.5.0's change to `onResolve` scope is not confirmed from Bun sources or release notes.
- Authorized-Work and Publication-Target are not selected.

## Next-Action

Summary: Trace three failure mechanisms
Action: Trace the #15208, #1474, and #1674 failures under Bun 1.5.0 to the hook call that answers each, and test a host-importer decline against all 26 files.
Done-When: Each group has an observed mechanism and the decline's result under both Bun versions is recorded.
