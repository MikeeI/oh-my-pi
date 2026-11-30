# System Prompt Customization

How the coding agent assembles its system prompt and what users can control through files and CLI flags.
The controllable files are `SYSTEM.template.md`, `SYSTEM.md`, `APPEND_SYSTEM.md`, and `TITLE_SYSTEM.md`.
Programmatic API options are called out where they expose the same routes or full replacement.

Primary implementation:

- `packages/coding-agent/src/main.ts` (`buildDiscoveredSystemPromptOptions`)
- `packages/coding-agent/src/sdk.ts` (`CreateAgentSessionOptions`, prompt construction)
- `packages/coding-agent/src/system-prompt.ts` (`discoverSystemPromptSources`, `buildSystemPrompt`, `BuildSystemPromptOptions`)
- `packages/coding-agent/src/prompts/system/system-prompt.md` (default instruction template)
- `packages/coding-agent/src/prompts/system/custom-system-prompt.md` (plain `SYSTEM.md` template)
- `packages/coding-agent/src/prompts/system/project-prompt.md` (generated `<project-context>` footer)
- `packages/coding-agent/src/prompts/system/workspace-prompt.md` (generated `<workspace-context>` block)

## Block layout and prompt caching

The provider-facing prompt is an ordered block array.
Static, cwd-independent blocks come first: block 0 (the default, custom, or template instruction block) and eval-prelude guidance.
Working-directory-derived sections follow in two trailing blocks.
The project footer opens with `<project-context>` and stays stable across sessions in one directory:

- workstation data;
- context files with their paths (`<repo-rules>`);
- `<dir-context>` pointers;
- the final completion requirements;
- the append text.

The workspace block opens with `<workspace-context>` and carries state that changes within one directory:

- `<workspace-tree>` and `<workspace-roots>`;
- active nested-repository context.

The workspace block is omitted when none of its sections render.
Task subagents append their per-spawn role/assignment block after these blocks.

On Anthropic, the system cache breakpoint lands on the last block before the first `<project-context>` or `<memories>` block.
Sessions and subagent spawns of the same agent in different directories therefore share the static prompt as a cached prefix.
One example is one git worktree per task.
When a breakpoint stays free after message anchoring, as on a session's first request, it lands on the `<project-context>` footer.
New sessions in the same directory then also read the project footer from cache; the mtime-ordered workspace tree stays outside it.
Later turns spend both message breakpoints, which already cover the footer, and the tool-definition breakpoint stays in place.
Other providers receive the same ordered blocks.

## Inputs and precedence

| Input                                   | Source                 | Effect                                                                                                                             |
| --------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--system-template <path>` | CLI | Strictly reads Jinja source and replaces the bundled instruction block. |
| `--system-prompt <text-or-file>`        | CLI                    | Existing plain-text custom route. Highest custom-prompt precedence. Mutually exclusive with the template flag.                     |
| `SYSTEM.template.md` | Discovered config file | Used when no explicit override or higher-precedence `SYSTEM.md` applies. |
| `SYSTEM.md`                             | Discovered config file | Existing plain-text custom route. Used only when no explicit override is supplied.                                                 |
| `--append-system-prompt <text-or-file>` | CLI                    | Adds plain text to the rendered prompt. Highest append precedence.                                                                 |
| `APPEND_SYSTEM.md`                      | Discovered config file | Existing plain-text append route; used when the append flag is absent.                                                             |
| `model-instructions/*.md`               | Discovered config dir  | Per-model plain text placed at a named section of the prompt. See [Per-model instructions](#per-model-instructions).               |
| `systemPromptTemplates`                 | `config.yml` setting   | Per-model template file. Used only when no custom prompt above applies. See [Per-model templates](#per-model-templates). |

**CLI precedence:** An explicit `--system-prompt` or `--system-template` flag wins over discovered `SYSTEM.template.md` and `SYSTEM.md`.
An explicit `--append-system-prompt` wins over discovered `APPEND_SYSTEM.md`.
The two custom-prompt flags are mutually exclusive, and supplying both fails clearly.
An explicitly supplied empty `--system-prompt` literal still counts as explicit and suppresses custom-prompt discovery.

That empty literal suppresses discovered `SYSTEM.md` and `SYSTEM.template.md`, but does not disable OMP-generated instructions.
Only the programmatic `CreateAgentSessionOptions.systemPrompt` full-replacement option does that.

Without an explicit custom source, discovery is project-first, then user-level.
Within each scope a literal beats a template.
Project `SYSTEM.md` beats project `SYSTEM.template.md`, which beats user `SYSTEM.md`, which beats user `SYSTEM.template.md`.
`SYSTEM.md` is the long-established override.
An existing literal therefore keeps working until its author deliberately removes it in favor of a template.
Project `SYSTEM.md` and `SYSTEM.template.md` resolve from the nearest non-empty ancestor `.omp`.
From a nested cwd, that is typically the repo-root `.omp`.
`.agent` / `.agents` directories are not template sources.
`.claude`, `.codex`, and `.gemini` project bases resolve at the launch cwd.
Foreign user bases require `enabledProviders` opt-in; `CLAUDE_CONFIG_DIR` also opts in and relocates the Claude user base.

The native user path follows the active profile: with `omp --profile work`, `~/.omp/agent` becomes `~/.omp/profiles/work/agent`.
`PI_CONFIG_DIR` changes the native config-directory name.
Capability discovery for `SYSTEM.md` uses `getAgentDir()` and therefore honors `PI_CODING_AGENT_DIR`.
The shared config-base lookup for `APPEND_SYSTEM.md` and `TITLE_SYSTEM.md` does not use that variable as an arbitrary replacement base.
An explicit CLI flag or programmatic API option still wins over every discovered file.
See [Configuration usage](./config-usage.md) for the shared config-directory contract.

`--system-template <path>` is a strict file path.
A missing, unreadable, empty, or non-regular path is an error, never a literal prompt.
Every discovered `SYSTEM.template.md` is mandatory.
An empty, unreadable, dangling, or malformed template fails startup with an error naming the template file.
It never falls back to another prompt.
A same-scope literal always wins discovery, so a template beside a literal is never rendered and OMP warns that it is ignored.
Later runtime rebuilds re-read and re-render the selected template file; run `/reload` to apply an edit now.
Raw `SYSTEM.md`, `--system-prompt`, `APPEND_SYSTEM.md`, and `--append-system-prompt` sources load once at launch; restart OMP after editing them.
Discovered `model-instructions/*.md` files come through the discovery cache, which `/reload` drops before re-rendering the prompt.

### Text or file resolution

The existing plain-text flags keep their resolution rules.
For a single-line `--system-prompt` or `--append-system-prompt` value, OMP first tries to read that value as a file path.
If reading fails because the path does not exist (or is too long to be a path), the value is used literally.
A value containing a newline is used literally without a file read.
Other file-read failures are logged and the original value is still used literally.
This fallback does **not** apply to `--system-template`.

## What plain `SYSTEM.md` replaces

`SYSTEM.md` replaces the first system block verbatim.
Remaining generated blocks stay intact.

The first block's bundled role, skill and rule listings, and tool guidance are replaced.
This differs from the SDK `customSystemPrompt` option, which uses the bundled plain custom template.

The separate `<project-context>` footer remains and carries:

- workstation data;
- discovered context files;
- deeper-directory context pointers;
- the final completion requirements;
- generated append material, including MCP server guidance.

The `<workspace-context>` block follows with optional workspace information and active nested-repository context.
Optional extra system blocks, such as computer-tool safety, also remain when applicable.
Provider-callable tool schemas are still generated by the provider-facing session.

What disappears is the content unique to the default instruction template:

- its built-in role/personality text;
- tool inventory and general tool policy;
- the internal-URL catalog;
- exploration/delegation/workflow rules;
- the mounted-tool command catalog.

Tool availability and project context discovery are unchanged.

Consequences:

- To add a few instructions while retaining the complete default prompt, use only `APPEND_SYSTEM.md` or `--append-system-prompt`.
- To replace the first block literally without replacing every provider-facing block, use `SYSTEM.md` or `--system-prompt`.
- If a plain custom prompt still needs the default tool policy or workflow, copy and maintain the required guidance yourself.
  Selective inheritance from `system-prompt.md` is not supported.

### Append placement

The CLI adds `APPEND_SYSTEM.md` or `--append-system-prompt` as a separate literal block.
It comes after the generated project and workspace blocks, regardless of the selected first block.
Generated append content, such as MCP server guidance, stays in the project block.
The SDK `appendSystemPrompt` option instead uses the project append slot.

## Inputs by session type

Which automatic inputs reach each kind of session.
An input applies only when it exists or is enabled, and Personality means the default template's personality block.
Advisors build a dedicated prompt that also carries memory instructions and the shared and per-advisor instructions.
`@path` imports in `WATCHDOG.md` are expanded.

| Input                                         | Main session | Task subagent | Advisor/watchdog |
| --------------------------------------------- | ------------ | ------------- | ---------------- |
| `AGENTS.md`                                   | Discovered   | Not inherited | Inherited        |
| `CLAUDE.md`                                   | Discovered   | Inherited     | Inherited        |
| `APPEND_SYSTEM.md` / `--append-system-prompt` | Yes          | No            | No               |
| MCP tools                                     | Yes          | Inherited     | No               |
| MCP server instructions                       | Yes          | Inherited     | No               |
| `WATCHDOG.md`                                 | No           | No            | Yes              |
| Personality                                   | Configured   | `none`        | None             |

1. Task subagents exclude inherited and newly discovered `AGENTS.md` files, including user context and additional roots.
   Explicit `--agents-file` replacements are also excluded regardless of filename.
   Text pulled in through `@` imports of retained files is not filtered.
2. Context discovery selects one user file and one project file per directory depth, and higher-priority providers win.
   Other tools' home-directory files are never read.
   A standalone `CLAUDE.md` is supported.
3. A task agent's `tools:` list does not remove MCP tools or server instructions.
   The tools stay available top-level or as bash tool commands.
   Plan-mode tasks and children of restricted sessions run with `restrictToolNames`, which drops both.

## Template route

`SYSTEM.template.md` and `--system-template <path>` select Jinja source from a file.
Programmatic callers pass the source itself to `CreateAgentSessionOptions.systemPromptTemplate` or `buildSystemPrompt`.
The selected template has access to the same live data as the bundled `system-prompt.md`.

Generated blocks outside block 0 remain normal and are retained:

- the `<project-context>` footer with generated context and append material, and the `<workspace-context>` block with workspace and active nested-repository context;
- computer safety;
- provider tool schemas.

`/context` shows each context file and skill in its own category when a `{% for %}` iteration renders it on lines of its own. A template that lists skills inline keeps them in System Prompt. Instruction files come from the project block, so the template does not affect their attribution.

Data-driven sections that normally live inside the bundled template are not appended by magic.
`skills`, `rules`, `alwaysApplyRules`, `toolInventory`, `internalUrls`, `internalUrlReference`, `mountedCommands`, `toolCommandDocs`, and `hasDynamicToolCommands` are available to the template.
Each is emitted only if the template references it.
`internalUrls` renders one line per internal URL scheme available in the session.
`internalUrlReference` renders the sub-path, query, and limit grammar those lines leave out, one line per scheme.
The bundled template inlines it only when `read` is absent, because `read help://read/urls` serves it on demand.
In particular, omitting `{{toolInventory}}` or `{{toolCommandDocs}}` omits that in-block catalog.
The bundled template's `# Tool Commands` section is gated on `{% if mountedCommands %}`.
It says each listed tool is also a command in `{{toolRefs.bash}}` with `--help` usage derived from its schema, then inserts `{{toolCommandDocs}}` for the catalog and inlined usage.
A mounted tool's `{{toolRefs.<tool>}}` is its bare name, which is also the command to run.
`hasDynamicToolCommands` is true when any mounted command carries a dynamic summary.
A mount notice renders `tool-command-mount-notice.md`, and mounted MCP guidance renders `mcp-tool-command-guidance.md`.
Mount-notice dedupe follows the rendered output.
The rebuild claims the catalog names only when its rendered block 0 actually contains the `toolCommandDocs` text.
A template that references `{{toolCommandDocs}}` therefore keeps dedupe, while one that omits the section stays honest.
The plain custom prompt route (`SYSTEM.md` / `--system-prompt`) never claims it.

The language uses a Jinja-style subset plus three extensions: loop separators, nullish coalescing, and slots. `{{ expr }}` outputs an expression; `{% if %}` / `{% elif %}` / `{% else %}` / `{% endif %}`, `{% for %}` / `{% else %}` / `{% endfor %}`, `{% set %}`, `{% raw %}`, and `{# comments #}` are available. Expressions support literals; property and index access; `not`, `and`, `or`; comparisons; `in`; `+`, `-`, and `~`; conditional expressions; and defined tests. Filters are `join`, `length`, `default`, `tojson`, `plural`, `wrap`, `trim`, `yield_schema`, `format`, and `indent(width)`.
 
- `{% for x in xs if predicate sep ", " %}{{ x }}{% else %}none{% endfor %}` inserts the string separator between filtered iterations, never before the first or after the last. The filter is optional, as is `sep`; the separator expression is evaluated in the enclosing scope once when needed and must yield a string. Tag-only boundary lines around a separator loop body are layout: multiline and inline bodies render alike. Use `sep "\n\n"` for exactly one blank line between iterations. The `else` branch still runs when no items pass the filter.
- `{{ value ?? "fallback" }}` uses the fallback only for null or undefined, evaluates it lazily, and keeps values such as `false`, `0`, and `""`. `??` associates right-to-left, with precedence below `or` and above inline `if … else`. By contrast, `value | default("fallback")` also substitutes for falsey values.
- `{% slot name %}` declares an empty named block without an end tag. It behaves like `{% block name %}{% endblock %}` for append, prepend, replacement, metadata, and typing.
 
Values inserted into a template are data, not a second template pass: template-looking text inside `toolCommandDocs`, context files, tool descriptions, or other values is not recursively rendered.

Use effective session settings and live tool data rather than copying today's rendered prose.
`subagent` is true when rendering a task subagent's prompt.
The bundled templates use it to replace verification duties with a hand-off to the main agent.
`eagerTasks` and `eagerTasksAlways` reflect task settings captured when the session starts.
`toolCommandDocs`, `toolInventory`, and `toolRefs` reflect mounted tool commands and tool state whenever the prompt rebuilds.
`toolCommandDocs` also reflects the `tools.commandDocs` / `tools.commandInline` settings used for that rebuild.

The project block already renders `contextFiles` and the compositional append slot.
Do not render these again in the main template unless duplicates are intentional.

Treat both sides of this boundary as prompt input.
Protect template files like other system-level configuration.
Review workspace, extension, MCP, and mounted tool command descriptions before treating them as trusted policy.
A dynamic command summary is third-party text.
The CLI re-reads the selected template file on every prompt rebuild; run `/reload` after editing it.
Programmatic raw source (`systemPromptTemplate`) is already in memory: rebuilds re-render it with current live data and settings.

## Plain-text and template contracts

`SYSTEM.md`, `APPEND_SYSTEM.md`, `--system-prompt`, and `--append-system-prompt` remain plain text. They are values inserted into bundled templates; their contents are not recursively compiled.

`@path` imports in `SYSTEM.md`, `APPEND_SYSTEM.md`, and a file passed to `--append-system-prompt` are expanded the same way as in context files, relative to the importing file. Literal `--append-system-prompt` text is used as is.

For example, if `SYSTEM.md` contains:

```text
Working in
{{cwd}}
on
{{date}}.
{% if internalUrls %}Internal URLs available.{% endif %}
```

those characters reach the model literally.
Internal values such as `cwd`, `skills`, `rules`, and `toolRefs` remain private implementation details for the plain route.
The calendar date is not exposed as a template value.
It rides a per-request reminder on the first user turn together with the session cwd.

`SYSTEM.template.md`, `--system-template`, and the SDK template options compile Jinja.
A malformed or empty template fails clearly rather than falling back.
Per-model `systemPromptTemplates` are the exception: a missing, empty, or malformed file leaves the bundled prompt active.

## Recipes

### Add rules to the default prompt

Create `APPEND_SYSTEM.md` without a `SYSTEM.md` or `SYSTEM.template.md`:

```text
# ~/.omp/agent/APPEND_SYSTEM.md
Prefer Bun APIs over Node APIs in this project.
When you change a public function, run `bun check` before yielding.
```

### Supply a custom base prompt

```text
# <cwd>/.omp/SYSTEM.md
You are a code reviewer. Read changes, surface concrete issues, and never edit files.
Cite paths with backticks.
```

OMP still adds the generated context, skills, rules, and project/environment footer.
It does not add the default instruction template's tool and workflow guidance.

### Migrate the bundled prompt

1. Copy `packages/coding-agent/src/prompts/system/system-prompt.md` to `~/.omp/agent/SYSTEM.template.md` or `<cwd>/.omp/SYSTEM.template.md`.
2. Edit the prose while retaining required Jinja statements and live-data placeholders.
3. NEVER copy a rendered `/dump` prompt: it freezes settings, tool catalogs, and mounted tool command data.
4. Diff your template against the shipped source path when updating OMP.
5. Remove or rename any same-scope `SYSTEM.md`.
   A discovered literal beats a discovered template, so the template takes effect only once the literal is gone.

### Supply a template

Create `<cwd>/.omp/SYSTEM.template.md` (or pass the same file to `--system-template`):

```jinja
# Delegation
{% if eagerTasksAlways %}
After settling the design, MUST delegate substantial work through `{{ toolRefs.task }}`.
{% elif eagerTasks %}
After settling the design, SHOULD delegate substantial work through `{{ toolRefs.task }}`.
{% else %}
Delegate only when the request or repository guidance calls for it.
{% endif %}

# Tools
{{toolInventory}}

{% if mountedCommands %}
# Tool Commands
The commands documented below (not the Tool Inventory above) run inside `{{ toolRefs.bash }}`: `<tool> <positional> [--flag value]`; `<tool> --help` prints usage derived from its schema.
Raw JSON arguments object: `-j '<json>'`, `@file`, or `-` (stdin); bad arguments exit 2 with a usage hint.
{{toolCommandDocs}}
{% endif %}
```

This is a complete, runnable Markdown template. It uses statements, expressions, and live fields. It deliberately references `eagerTasksAlways`, `eagerTasks`, `toolInventory`, `mountedCommands`, `toolRefs`, and `toolCommandDocs`; omitted fields would not be inserted automatically.

### Migrating a Handlebars template

Old block syntax is rejected with an error that names the new syntax. Plain `{{variable}}` and `{{a.b}}` still work for strings, numbers, and booleans. Use `| join` for lists or `| tojson` for structured values.

Run `bun scripts/migrate-prompt.ts path/to/SYSTEM.template.md` from the source checkout to preview conversion.
Add `--write` to update the file in place.
The converter reports constructs it cannot translate.

| Old | New |
| --- | --- |
| `{{#if a}}…{{else}}…{{/if}}` | `{% if a %}…{% else %}…{% endif %}` |
| `{{#unless a}}…{{/unless}}` | `{% if not a %}…{% endif %}` |
| `{{#each xs}}{{name}}{{/each}}` | `{% for x in xs %}{{ x.name }}{% endfor %}` |
| `{{#has tools "lsp"}}…{{/has}}` | `{% if "lsp" in tools %}…{% endif %}` |
| `{{#ifAny a b}}…{{/ifAny}}` | `{% if a or b %}…{% endif %}` |
| `{{#when a "==" b}}…{{/when}}` | `{% if a == b %}…{% endif %}` |
| `{{#list xs}}{{this}}{{/list}}`, `{{join xs ", "}}` | `{{ xs \| join(", ") }}` |
| `{{{raw}}}` | `{{ raw }}` |

### Per-model templates

`systemPromptTemplates` in `config.yml` maps model-selector substrings to template files. A matching template replaces the bundled `system-prompt.md` for that model:

```yaml
systemPromptTemplates:
  "openrouter/qwen": ~/.omp/agent/prompts/qwen-openrouter.md
  "qwen": ~/.omp/agent/prompts/qwen.md
```

#### Start from the bundled template

Base every per-model template on the bundled default instruction template. Reference copy: [`system-prompt.md` on GitHub](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/prompts/system/system-prompt.md) (in a checkout: [`packages/coding-agent/src/prompts/system/system-prompt.md`](../packages/coding-agent/src/prompts/system/system-prompt.md)); use the file from the tag matching your installed version. Copy that file, then adapt its prose for the target model. It carries the tool policy, delegation, and workflow guidance a template written from scratch would lose, plus the sections only the template inserts (`{{toolInventory}}`, `{{skills}}`, `{{rules}}`, `{{alwaysApplyRules}}`, `{{internalUrls}}`, `{{toolCommandDocs}}`, `{% if subagent %}`); a template that omits one renders without that section. Follow [Migrate the bundled prompt](#migrate-the-bundled-prompt), and diff your copy against the shipped file after each OMP update.

#### Matching

- Keys match the active `provider/model-id` as case-insensitive substrings.
- When several keys match, the longest wins regardless of config order (the same rule as `edit.modelVariants`): above, `openrouter/qwen/qwen3-coder` uses `qwen-openrouter.md` and every other qwen model uses `qwen.md`.
- Blank keys are rejected. Use `SYSTEM.md`, `SYSTEM.template.md`, or `APPEND_SYSTEM.md` for a prompt that applies to every model.
- Paths must be absolute or start with `~/`. Relative paths are rejected because they would resolve to a different file in each project and subagent worktree.

#### Runtime behavior

- Templates also apply to subagent sessions; keep the `{% if subagent %}` branches from the bundled template.
- The prompt re-renders when the selected template changes: on `/model` and role switches, retry-fallback hops, and mid-session edits to `systemPromptTemplates`.
- Explicit and discovered prompts (`--system-prompt`, `--system-template`, `SYSTEM.md`, `SYSTEM.template.md`) take precedence; the per-model file is not read while one of them applies.
- Unlike a discovered `SYSTEM.template.md`, a missing, empty, or malformed file logs a warning and falls back to the bundled prompt.

### Per-model instructions

Each Markdown file in a `model-instructions/` folder adds its body to the prompt while a matching model is active, at a chosen place, without copying the whole prompt into a [per-model template](#per-model-templates). The folders are `~/.omp/agent/model-instructions/` (user) and `<cwd>/.omp/model-instructions/` (project); nothing is added until a file exists.

`~/.omp/agent/model-instructions/deepseek-flash.md`:

```markdown
---
models: "**/deepseek-*-flash"
at: general
---
Issue every independent tool call in one message.
```

`~/.omp/agent/model-instructions/qwen.md`:

```markdown
---
models: ["qwen/*", "openrouter/qwen/*"]
exclude: "**/*coder*"
at: critical
---
Keep replies under ten lines.
```

#### Matching

- `models` (required) and `exclude` take a glob or a list of globs; quote globs that start with `*`, which YAML otherwise reads as an alias. They match like `enabledModels`: case-insensitive, against both `provider/model-id` and the bare model id. `*` stops at `/`, so `**/deepseek-*` also matches routed ids such as `openrouter/deepseek/deepseek-v4.1-flash`; `provider/*` matches every model of that provider.
- A file applies when any `models` glob matches and no `exclude` glob does. Every matching file applies: user files first, then project files, each by file name. A project file shadows the user file of the same name.

#### Placement

`at` names the section the text is added to the end of. Default: `append`.

| Anchor | End of |
| --- | --- |
| `engineering` | Engineering |
| `skills_rules` | Skills & Rules |
| `tools` | Tool inventory and tool commands |
| `general` | Tool Policy › General |
| `tool_io` | Tool I/O |
| `specialized_tools` | Specialized Tools |
| `exploration` | Exploration |
| `delegation` | Delegation |
| `before_editing` | Workflow › Before Editing |
| `verify` | Workflow › Verify (Hand-off for subagents) |
| `cleanup` | Workflow › Cleanup |
| `delivery` | Delivery |
| `critical` | The closing `<critical>` list |
| `append` | The project block, after the `APPEND_SYSTEM.md` / `--append-system-prompt` text |

When a section is not rendered (for example Delegation without the `task` tool), its text follows the preceding section. A custom template (`SYSTEM_TEMPLATE.md`, `systemPromptTemplates`) can declare the same anchors with `{% slot <name> %}`. Text for an anchor the active prompt lacks, including every anchor under a plain `SYSTEM.md`, goes to `append`.

#### Runtime behavior

- A file with an unknown frontmatter key, an unknown anchor, missing or malformed globs, or an empty body is skipped with a warning in the log naming the file and every problem.
- The body is trimmed and inserted as its own paragraph, without template interpretation. Text at a section anchor is part of the first system block, so it changes that block's cache prefix for the matching model only.
- The instructions follow the model you chose: `/model` and role switches add or remove them, and task subagents get the files matching their own model. A retry-fallback hop keeps the primary model's instructions, so the fallback request reuses the prompt instead of breaking its cache. Files come through the discovery cache like rules; see [Applying edits mid-session](#applying-edits-mid-session).

### Replace the personality block

The default template renders a personality block chosen by the `personality` setting (`default`, `friendly`, `pragmatic`, `none`).
A user-level `PERSONALITY.md` replaces the selected preset's text:

```text
# ~/.omp/agent/PERSONALITY.md
Follow ASD-STE100 Simplified Technical English for all responses.
```

Only the agent directory is checked: `~/.omp/agent` by default, profile- and XDG-aware.
There is no project-level or other-config-base lookup.
`personality: none` still omits the block entirely, as does print mode (`-p`, `--mode json`); subagents always run with `none`.
An empty or unreadable file falls back to the configured preset with a logged warning.

### Customize automatic session titles

`SYSTEM.md` and `APPEND_SYSTEM.md` do not affect title-generation calls.
Use `TITLE_SYSTEM.md`:

```text
# ~/.omp/agent/TITLE_SYSTEM.md
Generate a session name using lowercase `<type>:<primary-objective>`.
If the message has no concrete task, output exactly `none`.
```

`TITLE_SYSTEM.md` is looked up in `<cwd>/.omp/` first, then `~/.omp/agent/`, with no ancestor walk.
`.claude/` and `.codex/` directories are not searched.
When it is absent, OMP titles a new session from a fork of its first reply, using the session's own model on the cached prompt.
The bundled tiny-model title prompt is the fallback.
The override is used for both initial automatic titles and replan-driven title refreshes.
It turns the reply fork off, so titles come from the tiny title model.

Generated title output has an enforced normalization contract even with a custom prompt.
OMP considers only the first trimmed line.
It strips surrounding quotes, `<title>...</title>` markers, and terminal punctuation.
It treats `none` or `<title/>` as “no title yet.”
A result longer than 80 characters or 12 words is rejected rather than truncated.
Empty, deferred, or rejected output leaves the session unnamed, so a later eligible title attempt can name it.

## Programmatic API options

Programmatic API callers use separate options, not CLI flags:

- `CreateAgentSessionOptions.systemPromptTemplate` and `buildSystemPrompt({ systemPromptTemplate })` take raw Jinja source;
- `CreateAgentSessionOptions.customSystemPrompt` is already-loaded literal text;
- `buildSystemPrompt`'s `customPrompt` is plain text with path-or-literal resolution, and `resolvedCustomPrompt` is already-loaded text.

A template source and literal custom prompt cannot be combined.
`systemPromptTemplate` conflicts with `customSystemPrompt` in `CreateAgentSessionOptions`.
It also conflicts with `customPrompt` / `resolvedCustomPrompt` in `buildSystemPrompt`.
These combinations fail clearly instead of silently choosing one.

## Full provider-facing replacement (programmatic API only)

`CreateAgentSessionOptions.systemPrompt` is a different, lower-level programmatic API.
A fixed string or array—including an empty string or array—replaces every OMP-generated block.
It bypasses discovery and rendering of an unused system-prompt template.
It does not bypass option validation.
Defining both `systemPromptTemplate` and `customSystemPrompt` is rejected even when either value is empty.
The same rejection applies when `systemPrompt` is a fixed replacement.
A callback instead receives the generated block array after normal template/custom assembly and returns its replacement.
Normal template discovery and errors apply to that route.
Either form can omit all generated context and safety blocks.

`CreateAgentSessionOptions.systemPromptTemplate` is the compositional programmatic API described above: it accepts raw template source, replaces block 0, and keeps the OMP-generated footer (context, active-repository context, append text), safety blocks, and provider tool schemas. It is mutually exclusive with `customSystemPrompt`. The exported `buildSystemPrompt({ systemPromptTemplate })` option has the same raw-text contract and conflict behavior; its `customPrompt` option remains plain text with path-or-literal resolution.

The CLI uses a callback to replace only the first block for literal overrides or append an explicitly selected block.
It retains generated project, workspace, and safety blocks.

## Quick reference

| Goal                                                                       | Use                                                                                                                    |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Add instructions while keeping the complete default prompt                 | `APPEND_SYSTEM.md` or `--append-system-prompt`                                                                         |
| Add instructions for specific models at a chosen section                   | `model-instructions/*.md` files                                                                                        |
| Replace the default instruction block with plain text                      | `SYSTEM.md` or `--system-prompt`                                                                                       |
| Replace the default instruction block with a template | `SYSTEM.template.md` or `--system-template <path>` |
| Replace the default instruction block for specific models                  | `systemPromptTemplates` setting, starting from a copy of [`system-prompt.md`](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/prompts/system/system-prompt.md) |
| Supply raw template source through the programmatic API                    | `CreateAgentSessionOptions.systemPromptTemplate` or `buildSystemPrompt({ systemPromptTemplate })`                      |
| Replace every provider-facing system block                                 | `CreateAgentSessionOptions.systemPrompt`                                                                               |
| Customize automatic session titles                                         | `TITLE_SYSTEM.md`                                                                                                      |
| Replace the personality block while keeping the rest of the default prompt | `PERSONALITY.md`                                                                                                       |
| Use `{{cwd}}` or other internal variables in a plain user file             | Not supported; plain user content is inserted verbatim                                                                 |
| Include live settings, tool inventory, or mounted tool command docs in a template          | Reference the corresponding fields, such as `{{eagerTasks}}`, `{{toolInventory}}`, and `{{toolCommandDocs}}`       |
| Inherit selected default-template sections automatically                   | Not supported; a template must reference the data it needs                                                             |
| Per-directory override                                                     | A supported project config base; native `.omp` and `.agent` / `.agents` custom prompts also support ancestor discovery |
| Global override                                                            | The active native agent directory, or another supported user config base                                               |
