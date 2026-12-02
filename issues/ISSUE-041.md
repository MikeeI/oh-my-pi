# ISSUE-041 — Prompt migration: legacy list blocks are unsupported

State: Implementing
Authorized-Work: Pull-Request-Implementation
Publication-Target: Not-Selected
External-Reference: Not published.
Contribution-Priority: Medium
Root-Cause-Confidence: High
Finding-Category: Correctness
Created: 2026-12-02
Updated: 2026-12-02
Source: `upstream/main@2e32ac5a8b436274a2b70de6c239714cc57a391b`

## Root-Cause

[S] `scripts/migrate-prompt.ts` handles several legacy block helpers but has no `list` conversion and rejects it as an unsupported block helper.
[S] `git fetch -q upstream` followed by `git show upstream/main:scripts/migrate-prompt.ts | grep -c list` printed `0` on the recorded revision.

## Reach-and-Impact

[O] Conversion failed for `/root/projects/project-chromium-security-audit/.omp/SYSTEM.template.md` and `/root/projects/project-webkit-research/.omp/SYSTEM.template.md`, both containing legacy list blocks.
[S] Historical bundled templates used list blocks, so users who copied and customized them can encounter this conversion gap.
The frequency beyond these two local templates is not measured.

## Evidence

- [S] At `6f4420a6e5^`, `git grep -n '#list' 6f4420a6e5^ -- 'packages/coding-agent/src/prompts/system/*.md'` finds uses in `project-prompt.md`, `system-prompt.md`, and `custom-system-prompt.md`, including `prefix` and `join` options.
- [S] `git show 6f4420a6e5^:packages/utils/src/prompt.ts` shows the `list` helper renders nothing for non-arrays or empty arrays, defaults `prefix` and `suffix` to empty and `join` to newline, and decodes `\n` and `\t` in the separator.
- [S] At the recorded upstream revision, `docs/system-prompt-customization.md:160-162,199-209` recommends copying the bundled prompt to `SYSTEM_TEMPLATE.md`, provides the converter command, and maps `{{#list xs}}{{this}}{{/list}}` to `{{ xs | join(", ") }}`.
  The personal checkout's corresponding recipe uses `SYSTEM.template.md` at lines 276-278 and its migration table is at line 328.
- [O] With Bun 1.4.5 on Ubuntu 24.04, previewing the chromium and webkit files above exited 1 with empty stdout and respectively reported `:18:1: unsupported block helper 'list'` and `:13:1: unsupported block helper 'list'` on stderr.
- [S] Commit `f87c5e9fb7` on `fix/issue-041` converts a list block to a `for` loop whose `sep` is its `join` option (newline by default) with `prefix`/`suffix` around each item.
  It rejects a list `else` and braces or backslashes in affixes for manual migration.
- [O] That converter turned `{{#list environment prefix="- " join="\n"}}{{label}}: {{value}}{{/list}}` into a loop rendering `- OS: linux\n- Shell: bash` and converted the complete chromium template with exit 0.
- [O] The converted chromium template, after removing inputs the prompt builder no longer supplies, loads through `momp system-prompt inspect` with exit 0 (project commit `e0f5845655`).

## Bug-Reproduction

Environment: `personal` at `1e74b69770cc617debfe0b0b2da7710b4ebea5b3`, whose converter has no diff from the recorded upstream revision, Bun 1.4.5, Ubuntu 24.04.
Reproduction: Write `{{#list xs}}{{this}}{{/list}}` to `/tmp/omp-list-repro-ledger.hbs` and run `bun scripts/migrate-prompt.ts /tmp/omp-list-repro-ledger.hbs` from the repository root.
Actual [O]: Exit 1, empty stdout, and stderr `/tmp/omp-list-repro-ledger.hbs:1:1: unsupported block helper 'list'`.
Expected: A supported conversion preserving the legacy helper's newline-separated rendering, or an actionable manual path for constructs that cannot be preserved.
The reproduction file was deleted.

## Prior-Art

Coverage: On 2026-12-02, searched open and closed `can1357/oh-my-pi` issues and PRs for `"migrate-prompt"` and `"list helper"`.
The first query returned no issues or PRs.
The second returned three issues and six PRs with unrelated titles, not an identified same-root-cause owner.
Gaps: Those search hits and their comments were not fully reviewed, and discussions, releases, and project-linked forums were not searched.
Contribution fit: A focused PR is a candidate once prior-art coverage and compatibility are resolved and the user selects implementation work.

## Proposed-Change

Convert supported legacy list blocks to separator loops while preserving item scope, separator, prefix, suffix, and empty-list semantics.
Reject constructs that cannot be translated safely rather than silently changing output.

## Scope-and-Constraints

Preserve existing conversion behavior and non-array or empty-input behavior where the target engine permits it.
The documentation's comma-separated example does not express the legacy helper's default newline, so it is not sufficient as the conversion rule.
[O] A converted loop over an undefined or string value throws `Cannot iterate` in a strict render and renders nothing in a lenient render, matching the existing `{{#each}}` conversion rather than the legacy helper's silent empty output.
No runtime template-language redesign or unrelated migration work is in scope.

## API-and-Compatibility

Callers [S]: Users migrating persisted Handlebars prompt templates with `scripts/migrate-prompt.ts`.
Contract [S]: The legacy helper wraps each rendered item in its affixes and joins items with the decoded separator.
Compatibility: Preserve rendering for supported inputs and fail explicitly for unsupported cases.
Migration: Users must run the converter on their legacy templates and review unsupported constructs.

## Verification

`bun test packages/utils/test/migrate-prompt.test.ts` on `f87c5e9fb7` passes; the added case pins `prefix`, an escaped `join`, the default `this` scope, and a comma separator.
Empty-list, non-array, unsafe-affix, and list-`else` cases are not covered by a test.

## Pull-Request-Implementation

Authorization: the user instructed "fixe alles" on 2026-12-02 after the proposal to implement this on a `fix/issue-041` branch.
Branch: `fix/issue-041`
Base: `upstream/main@2e32ac5a8b436274a2b70de6c239714cc57a391b`
Scope: Convert legacy `{{#list}}` blocks in `scripts/migrate-prompt.ts`, add one converter test, and add one `packages/coding-agent/CHANGELOG.md` `[Unreleased]` `### Fixed` entry.
Commit: `f87c5e9fb7` (`fix(prompts): convert legacy list blocks in migrate-prompt`).
Push: `origin/fix/issue-041`.
Checks:

- `bun test packages/utils/test/migrate-prompt.test.ts` → 3 pass, 0 fail, 13 expects.
- `oxfmt` and `oxlint` on both changed source files → clean.
- `bun check` was not run.

## Publication-Blockers

Publication-Target is not selected, and no Publication-Draft exists.
The search hits listed under Prior-Art and their comments are not fully reviewed; discussions and releases are not searched.
`bun check` has not run on `f87c5e9fb7`.

## Next-Action

Summary: Finish prior art and checks
Action: Review the listed search hits, run `bun check` on `fix/issue-041`, then draft a New-pull-request Publication-Draft for user approval.
Done-When: Prior-Art names no same-root-cause owner, `bun check` passes on the branch head, and the exact pull request draft is recorded.
