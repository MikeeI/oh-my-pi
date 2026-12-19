# Issue and Pull Request Tracking

Read this index at the start of every agent session before repository work.
`FORMAT.md` owns research, lifecycle, drafting, implementation, and publication rules.
Each linked `issues/ISSUE-NNN.md` is the complete authoritative record for one root cause.
This file owns `Next-Finding-ID` and projects current issue-file state.
`Next-Action` is the 2–6 word `Next-Action/Summary` projection from the issue record.
When a row disagrees with its issue file, correct the row from the issue file in the same task.
ISSUE-020 is paused at the user's request; its lifecycle state does not authorize investigation.

Next finding ID: ISSUE-044

## Open-Findings

| ID | Finding | State | Authorized-Work | Publication-Target | Contribution-Priority | Next-Action | External-Reference |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [ISSUE-002](issues/ISSUE-002.md) | Eval registry: disabling the last live backend re-advertises every language | Investigating | Not-Selected | Not-Selected | High | Verify Eval commit boundary | Not published. |
| [ISSUE-010](issues/ISSUE-010.md) | LSP prompt: raw requests omit multi-server routing guidance | Implementing | Pull-Request-Implementation | New-pull-request | Medium | Review local LSP prompt PR | Not published. |
| [ISSUE-012](issues/ISSUE-012.md) | Prompt: metadata-free workspace tree | Submitted | Pull-Request-Implementation | New-pull-request | Medium | Await tree current-head review | https://github.com/can1357/oh-my-pi/pull/9152 |
| [ISSUE-014](issues/ISSUE-014.md) | LSP rename: previews omit edit details | Submitted | Pull-Request-Implementation | New-pull-request | Medium | Await preview PR review | https://github.com/can1357/oh-my-pi/pull/8401 |
| [ISSUE-015](issues/ISSUE-015.md) | Cache marker: implicit-provider cache collapse is never reported | Investigating | Not-Selected | Not-Selected | Medium | Measure implicit cache collapse | Not published. |
| [ISSUE-016](issues/ISSUE-016.md) | RPC wait: every event wake rescans the complete turn history | Investigating | Not-Selected | Not-Selected | Medium | Benchmark RPC completion wait | Not published. |
| [ISSUE-017](issues/ISSUE-017.md) | Session stats: aggregate messages through four full passes | Investigating | Not-Selected | Not-Selected | Low | Benchmark session stats scans | Not published. |
| [ISSUE-020](issues/ISSUE-020.md) | Read: internal-first mixed batches do not split | Submitted | Pull-Request-Implementation | New-pull-request | High | Await explicit investigation resumption | https://github.com/can1357/oh-my-pi/pull/10578 |
| [ISSUE-025](issues/ISSUE-025.md) | Task lifecycle: finished subagents stay fully live with only a time bound | Investigating | Not-Selected | Not-Selected | High | Measure representative live Child cost | Not published. |
| [ISSUE-028](issues/ISSUE-028.md) | Anthropic prompt cache: every new session re-writes the unanchored `<project-context>` block | Submitted | Research-and-Reporting | Existing-issue-comment | Medium | Await maintainer decision | https://github.com/can1357/oh-my-pi/issues/16883#issuecomment-6387558568 |
| [ISSUE-029](issues/ISSUE-029.md) | Codex prompt cache: sibling affinity follows the session headers, so sharing `prompt_cache_key` has no effect | Submitted | Research-and-Reporting | Existing-issue-comment | Low | Await maintainer decision | https://github.com/can1357/oh-my-pi/issues/16884#issuecomment-6387558727 |
| [ISSUE-032](issues/ISSUE-032.md) | Usage: Mistral Vibe Code budget is not reported | Submitted | Pull-Request-Implementation | New-pull-request | Medium | Await maintainer review | https://github.com/can1357/oh-my-pi/pull/18723 |
| [ISSUE-034](issues/ISSUE-034.md) | Compaction: the grace-cap pass aborts a running remote speculation and re-sends it | Submitted | Pull-Request-Implementation | New-pull-request | High | Approve rebased PR push | https://github.com/can1357/oh-my-pi/pull/20201 |
| [ISSUE-038](issues/ISSUE-038.md) | Startup: a cold built-in account default starts on another provider when no local discovery provider is enabled | Investigating | Not-Selected | Not-Selected | Medium | Select contribution path | Not published. |
| [ISSUE-041](issues/ISSUE-041.md) | Prompt migration: legacy list blocks are unsupported | Implementing | Pull-Request-Implementation | Not-Selected | Medium | Finish prior art and checks | Not published. |
| [ISSUE-042](issues/ISSUE-042.md) | Legacy compat: Bun 1.5 runs the legacy specifier hook for host and non-extension resolution | Submitted | Research-and-Reporting | New-issue | Medium | Await maintainer decision | https://github.com/can1357/oh-my-pi/issues/23416 |

## Archived-Findings

| ID | Finding | Authorized-Work | Publication-Target | Contribution-Priority | Archive-Reason | External-Reference |
| --- | --- | --- | --- | --- | --- | --- |
| [ISSUE-001](issues/archive/ISSUE-001.md) | Eval prompt: agent() children do not share the promised kernel state | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/9154 |
| [ISSUE-003](issues/archive/ISSUE-003.md) | Todo schema: items is described as append-only despite flattened init | Pull-Request-Implementation | New-pull-request | Low | Merged | https://github.com/can1357/oh-my-pi/pull/9159 |
| [ISSUE-004](issues/archive/ISSUE-004.md) | Bash prompt: timeout does not extend the auto-background cutoff | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/9155 |
| [ISSUE-005](issues/archive/ISSUE-005.md) | Task prompt: restricted specialist defaults are called general-purpose workers | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/9046 |
| [ISSUE-006](issues/archive/ISSUE-006.md) | Task prompt: same-file edits are not guaranteed to auto-resolve | Pull-Request-Implementation | New-pull-request | High | Merged | https://github.com/can1357/oh-my-pi/pull/9047 |
| [ISSUE-007](issues/archive/ISSUE-007.md) | Hub capability: disabled process supervision remains fully advertised | Pull-Request-Implementation | New-pull-request | High | Fixed-Elsewhere | Not published. |
| [ISSUE-008](issues/archive/ISSUE-008.md) | Read prompt: raw is not a universal converter or byte bypass | Not-Selected | Not-Selected | Medium | Fixed-Elsewhere | Not published. |
| [ISSUE-009](issues/archive/ISSUE-009.md) | Read SSH guidance: retired search and ssh tool names remain model-visible | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/9045 |
| [ISSUE-011](issues/archive/ISSUE-011.md) | Read: compact directory metadata spacing | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/9062 |
| [ISSUE-013](issues/archive/ISSUE-013.md) | LSP symbols: file query is ignored | Pull-Request-Implementation | New-pull-request | Medium | Fixed-Elsewhere | https://github.com/can1357/oh-my-pi/pull/8400 |
| [ISSUE-018](issues/archive/ISSUE-018.md) | Read guidance: known targets consume repeated model turns | Pull-Request-Implementation | New-pull-request | High | Withdrawn | https://github.com/can1357/oh-my-pi/pull/10465 |
| [ISSUE-019](issues/archive/ISSUE-019.md) | GitHub errors omit structured and request context | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/10581 |
| [ISSUE-026](issues/archive/ISSUE-026.md) | Output notices: middle-elided sink output names the wrong shown line ranges | Not-Selected | Not-Selected | Medium | Fixed-Elsewhere | Not published. |
| [ISSUE-027](issues/archive/ISSUE-027.md) | Prompt discovery: user templates ignore `PI_CODING_AGENT_DIR` | Not-Selected | Not-Selected | Medium | Fixed-Elsewhere | Not published. |
| [ISSUE-021](issues/archive/ISSUE-021.md) | tmux width resize duplicates an unfinished live row | Not-Selected | Not-Selected | High | Superseded | Not published. |
| [ISSUE-022](issues/archive/ISSUE-022.md) | tmux height burst erases finalized transcript tail on Stop | Not-Selected | Not-Selected | High | Superseded | Not published. |
| [ISSUE-023](issues/archive/ISSUE-023.md) | tmux: preserve resize leaves duplicate editor and status rows | Not-Selected | Not-Selected | High | Superseded | Not published. |
| [ISSUE-024](issues/archive/ISSUE-024.md) | tmux: stale paints detach the resize cursor anchor and overwrite accepted rows | Not-Selected | Not-Selected | High | Superseded | Not published. |
| [ISSUE-030](issues/archive/ISSUE-030.md) | Status line: Mistral Vibe login keys bill a subscription but render as metered spend | Research-and-Reporting | New-issue | Medium | Fixed-Elsewhere | https://github.com/can1357/oh-my-pi/issues/18374 |
| [ISSUE-031](issues/archive/ISSUE-031.md) | Prompt cache: a role edit in one instance rewrites every live session's task tool description | Research-and-Reporting | New-issue | High | Fixed-Elsewhere | https://github.com/can1357/oh-my-pi/issues/18716 |
| [ISSUE-033](issues/archive/ISSUE-033.md) | Anthropic prompt cache: a tool activated mid-session re-writes the system and message cache | Research-and-Reporting | New-issue | High | Fixed-Elsewhere | https://github.com/can1357/oh-my-pi/issues/19826 |
| [ISSUE-035](issues/archive/ISSUE-035.md) | LSP: aliased typescript installs crash typescript-language-server at initialize | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/20202 |
| [ISSUE-036](issues/archive/ISSUE-036.md) | ast_grep: truncated results omit the next skip offset | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/20203 |
| [ISSUE-037](issues/archive/ISSUE-037.md) | LSP: servers without `$/progress` hold every project-load wait for the 15 s fallback | Pull-Request-Implementation | New-pull-request | Medium | Merged | https://github.com/can1357/oh-my-pi/pull/20204 |
| [ISSUE-039](issues/archive/ISSUE-039.md) | Fallback chains: a known model of the wrong kind is reported only after discovery settles | Not-Selected | Not-Selected | Low | Not-Worth-Pursuing | Not published. |
| [ISSUE-040](issues/archive/ISSUE-040.md) | TUI: a running tool card taller than its viewport allocation collapses to a 2-row stub over blank rows | Research-and-Reporting | Existing-pull-request-comment | Medium | Fixed-Elsewhere | https://github.com/can1357/oh-my-pi/pull/20642#issuecomment-7222573267 |
| [ISSUE-043](issues/archive/ISSUE-043.md) | Legacy compat: the pi-ai shim's own import resolves back onto the shim under Bun 1.5 | Not-Selected | Not-Selected | Medium | Superseded | Not published. |
