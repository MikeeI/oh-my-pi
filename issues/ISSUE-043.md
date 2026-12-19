# ISSUE-043 — Legacy compat: the pi-ai shim's own import resolves back onto the shim under Bun 1.5

State: Investigating
Authorized-Work: Not-Selected
Publication-Target: Not-Selected
External-Reference: Not published.
Contribution-Priority: Medium
Root-Cause-Confidence: High
Finding-Category: Correctness
Created: 2026-12-19
Updated: 2026-12-19
Source: `upstream/main@f65d3e87e8`

## Root-Cause

Root-Cause [S]: `resolveLegacyPiSpecifier` answers the bare `@oh-my-pi/pi-ai` root with the package-root override `LEGACY_PI_AI_SHIM_PATH` for every importer, including the shim itself.
`legacy-pi-ai-shim.ts` imports `streamSimple` from and re-exports `@oh-my-pi/pi-ai`, so a hook run for the shim's own import makes the shim import itself and leaves every re-export empty.
Trigger [O]: Bun 1.5.0 runs the hook for host-module imports once `installLegacyPiSpecifierShim()` has run; Bun 1.4.5 does not.

## Reach-and-Impact

Reach [O]: source checkouts and source-link installs started with Bun 1.5.0 and a cold transpiler cache, both for `bun packages/coding-agent/src/cli.ts` and for test processes that load several SDK test files.
Reach [S]: npm-bundled installs and compiled binaries resolve the shim through `omp-legacy-pi-bundled:` virtual modules and are not affected.
Impact [O]: startup aborts with `SyntaxError: Export named 'streamSimple' not found in module '…/legacy-pi-ai-shim.ts'`.
Impact [A]: upstream CI pins Bun 1.4.5 (`.github/workflows/ci.yml`), so the failure surfaces only when CI or contributors move to Bun 1.5.

## Evidence

- [S] `packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts:1156` maps `${CANONICAL_PI_SCOPE}/pi-ai` to `LEGACY_PI_AI_SHIM_PATH` (`:1092`); `resolveLegacyPiSpecifier` (`:2991`) declines only when native resolution already equals the answer (`:3016`).
- [S] `packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts:29` imports `streamSimple` from `@oh-my-pi/pi-ai`; `:138` is `export * from "@oh-my-pi/pi-ai"`.
- [S] `packages/coding-agent/src/extensibility/extensions/loader.ts:66` installs the process-wide `Bun.plugin` at module load.
- [S] `legacy-pi-compat.ts:31` documents the assumption that `onResolve` no longer fires for transitive imports, which held through Bun 1.4.5.

## Bug-Reproduction

Environment: `personal@31b916db34` (upstream v19.8.2 base, same resolver code as `upstream/main@f65d3e87e8`), Bun 1.5.0 (`9749a871a`) and Bun 1.4.5, Ubuntu 24.04, `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`.
Reproduction: `bun test packages/coding-agent/test/sdk-model-selection.test.ts packages/coding-agent/test/agent-session-retry-fallback.test.ts`; also `bun packages/coding-agent/src/cli.ts -p --no-session --model mistral/devstral-latest "…"`.
Actual [O]: Bun 1.5.0 reports the `streamSimple` SyntaxError for the second test file and for the source CLI; with a warm cache the failure is intermittent; Bun 1.4.5 passes.
Expected: the shim's own canonical import resolves to the real pi-ai entry, as under Bun 1.4.5.

## Prior-Art

Coverage: upstream issues and PRs searched for `Bun 1.5`, `bun 1.5.0`, `legacy-pi-ai-shim`, `Export named not found shim`, and `onResolve legacy`; checked=2026-12-19.
Gaps: Bun 1.5.0 release notes for the `onResolve` scope change were not read.

- No thread owns Bun 1.5 compatibility of the legacy resolver.
- [#1474](https://github.com/can1357/oh-my-pi/issues/1474), [#15208](https://github.com/can1357/oh-my-pi/issues/15208) — Closed legacy-compat issues for other resolution paths; not this defect.
- ISSUE-042 — Same Bun 1.5 hook-scope trigger with other consequences; a host-importer decline there would also cover this defect.

Contribution fit: a focused PR fits when ISSUE-042 stays separate; if one host-importer fix resolves both, merge the contribution there and archive this record as Superseded.

## Proposed-Change

In `resolveLegacyPiSpecifier`, decline a resolution whose path equals `args.importer`, so a shim's own import of the package it replaces resolves natively.
Fork delta `0c7fcf473b` on `personal` implements exactly this guard (7 lines, contract `MOMP-LEGACY-SHIM-SELF-IMPORT`).

## Scope-and-Constraints

- Preserve: legacy extensions still receive the shim for `@oh-my-pi/pi-ai` and aliased scopes; the #12293 native-resolution decline stays.
- Exclude: the other Bun 1.5 consequences recorded in ISSUE-042.
- Cost: one guard in one function; no permanent test can reproduce it while CI pins Bun 1.4.5.

## Verification

- [O] With the guard under Bun 1.5.0 and a cold cache: the two-file reproduction passes 299/0 without the SyntaxError, and the source CLI `-p` answers.
- [O] With the guard under Bun 1.4.5: the 26 legacy-compat test files pass 179/0.
- [O] Under Bun 1.5.0 the legacy-compat set moves from 142 pass / 16 fail to 173 pass / 6 fail; the six remaining failures belong to ISSUE-042.

## Publication-Blockers

- Authorized-Work and Publication-Target are not selected.
- The fix exists only as a fork delta on `personal`; no `fix/issue-043` branch on `upstream/main` exists.
- Whether ISSUE-042's host-importer fix supersedes this guard is undecided.

## Next-Action

Summary: Select contribution path
Action: Ask the user to select Authorized-Work and Publication-Target, and whether this guard ships alone or inside ISSUE-042's fix.
Done-When: Authorized-Work, Publication-Target, and the ISSUE-042 relationship are recorded.
