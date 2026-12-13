/**
 * System prompt construction and project context loading
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ToolExample, TSchema } from "@oh-my-pi/pi-ai";
import { type InbandTool, renderToolInventory } from "@oh-my-pi/pi-ai/dialect";
import type { DelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { diffLines } from "@oh-my-pi/pi-natives";
import {
	$env,
	type CgroupLimits,
	formatBytes,
	getAgentDir,
	getProjectDir,
	hasFsCode,
	isEnoent,
	isInteractiveHost,
	logger,
	prompt,
	readCgroupLimits,
} from "@oh-my-pi/pi-utils";
import { contextFileCapability } from "./capability/context-file";
import { systemPromptCapability } from "./capability/system-prompt";
import { findRepoRoot } from "./capability/fs";
import { findConfigFile } from "./config";
import { findNearestProjectConfigDir } from "./discovery/builtin";
import type { SkillsSettings } from "./extensibility/settings";
import type { Personality } from "./session/settings";
import { type ContextFile, loadCapability, type SystemPrompt as SystemPromptFile } from "./discovery";
import { expandAtImports } from "./discovery/at-imports";
import type { EvalPreludeDefinition } from "./eval/preludes";
import { renderSkillDescriptions } from "./extensibility/skill-descriptions";
import { isSkillListed, loadSkills, type Skill } from "./extensibility/skills";
import { InternalUrlRouter } from "./internal-urls/router";
import type { SchemeHost } from "./internal-urls/types";
import activeRepoContextTemplate from "./prompts/system/active-repo-context.md" with { type: "text" };
import customSystemPromptTemplate from "./prompts/system/custom-system-prompt.md" with { type: "text" };
import defaultPersonality from "./prompts/system/personalities/default.md" with { type: "text" };
import friendlyPersonality from "./prompts/system/personalities/friendly.md" with { type: "text" };
import pragmaticPersonality from "./prompts/system/personalities/pragmatic.md" with { type: "text" };
import projectPromptTemplate from "./prompts/system/project-prompt.md" with { type: "text" };
import defaultSystemPromptTemplate from "./prompts/system/system-prompt.md" with { type: "text" };
import userAppendPromptTemplate from "./prompts/system/user-append.md" with { type: "text" };
import workspacePromptTemplate from "./prompts/system/workspace-prompt.md" with { type: "text" };
import type { SystemPromptSource, SystemPromptSources } from "./session/context-usage";
import type { ActiveRepoContext } from "./modes/view-model/status-line/host";
import type { ContextFileEntry } from "./tools";
import { expandTilde } from "./tools/path-utils";
import { shortenPath } from "./utils/render-utils";
import { resolveActiveRepoContext } from "./utils/active-repo-context";
import { isAgentsContextFile } from "./utils/context-files";
import { normalizePromptPath } from "./utils/prompt-path";
import { quotePosixArgument } from "./utils/shell-quote";
import type { ModelInstruction } from "./session/model-instructions";
import { matchModelPattern, type ModelPatternEntry } from "./utils/model-patterns";
import { AGENTS_MD_LIMIT, buildWorkspaceTree, type WorkspaceTree } from "./workspace-tree";

/** Bundled personality specs, keyed by the `personality` setting value. */
const PERSONALITY_SPECS: Record<Exclude<Personality, "none">, string> = {
	default: defaultPersonality,
	friendly: friendlyPersonality,
	pragmatic: pragmaticPersonality,
};

/**
 * Load the user-level PERSONALITY.md override for the system prompt's
 * personality block from `<agentDir>/PERSONALITY.md` (`~/.omp/agent` by
 * default; profile, XDG, and `PI_CODING_AGENT_DIR` aware). Returns null when
 * the file is absent, empty, or unreadable; callers then render the configured
 * preset. Read failures other than a missing file warn instead of failing the
 * build.
 */
async function loadPersonalityOverride(): Promise<string | null> {
	const filePath = path.join(getAgentDir(), "PERSONALITY.md");
	try {
		const content = (await Bun.file(filePath).text()).trim();
		if (content) return content;
		logger.warn("PERSONALITY.md is empty; using the configured personality preset", { path: filePath });
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to read PERSONALITY.md; using the configured personality preset", {
				path: filePath,
				error: String(error),
			});
		}
	}
	return null;
}

interface AlwaysApplyRule {
	name: string;
	content: string;
	path: string;
}

function normalizePromptBlock(content: string): string {
	return prompt.format(content, { renderPhase: "post-render" }).trim();
}

function splitComparablePromptBlocks(content: string | null | undefined): string[] {
	const normalized = firstNonEmpty(content);
	if (!normalized) return [];
	const rendered = normalizePromptBlock(normalized);
	// Split on blank-line paragraph boundaries, but not inside fenced code
	// blocks. A rule that appears only inside a fenced example in another file
	// is an example, not an instruction, so it must not count as containment.
	const blocks: string[] = [];
	let current: string[] = [];
	let inFence = false;
	for (const line of rendered.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			current.push(line);
			continue;
		}
		if (!inFence && line.trim() === "" && current.length > 0 && current[current.length - 1].trim() !== "") {
			const block = current.join("\n").trim();
			if (block.length > 0) blocks.push(block);
			current = [];
			continue;
		}
		current.push(line);
	}
	const tail = current.join("\n").trim();
	if (tail.length > 0) blocks.push(tail);
	return blocks;
}

/**
 * Check whether `ruleBlocks` appears as a contiguous subsequence of
 * `sourceBlocks`. Both inputs must already be normalized and split via
 * {@link splitComparablePromptBlocks}.
 */
function promptBlocksContain(sourceBlocks: string[], ruleBlocks: string[]): boolean {
	if (sourceBlocks.length === 0 || ruleBlocks.length === 0 || ruleBlocks.length > sourceBlocks.length) {
		return false;
	}
	for (let start = 0; start <= sourceBlocks.length - ruleBlocks.length; start += 1) {
		if (ruleBlocks.every((block, offset) => sourceBlocks[start + offset] === block)) return true;
	}
	return false;
}

function promptSourceContainsRule(source: string | null | undefined, ruleContent: string): boolean {
	return promptBlocksContain(splitComparablePromptBlocks(source), splitComparablePromptBlocks(ruleContent));
}

function dedupePromptSource(
	source: string | null | undefined,
	promptSources: Array<string | null | undefined>,
): string | null {
	if (!source) return null;
	return promptSources.some(promptSource => promptSourceContainsRule(promptSource, source)) ? null : source;
}

function dedupeAlwaysApplyRules(
	alwaysApplyRules: AlwaysApplyRule[] | undefined,
	promptSources: Array<string | null | undefined>,
): AlwaysApplyRule[] {
	if (!alwaysApplyRules || alwaysApplyRules.length === 0) return [];

	return alwaysApplyRules.filter(
		rule => !promptSources.some(source => promptSourceContainsRule(source, rule.content)),
	);
}

function firstNonEmpty(...values: (string | undefined | null)[]): string | null {
	for (const value of values) {
		const trimmed = value?.trim();
		if (trimmed) return trimmed;
	}
	return null;
}

const SYSTEM_PROMPT_PREP_TIMEOUT_MS = 5000;
async function getDistroName(): Promise<string | undefined> {
	if (process.platform !== "linux") return undefined;
	try {
		const content = await Bun.file("/etc/os-release").text();
		const match = /^PRETTY_NAME=(?:"([^"]*)"|'([^']*)'|([^\r\n]*))$/m.exec(content);
		return firstNonEmpty(match?.[1], match?.[2], match?.[3]) ?? undefined;
	} catch (error) {
		if (!isEnoent(error)) logger.debug("Could not read Linux distribution", { error: String(error) });
		return undefined;
	}
}

/**
 * Physical cores as unique sysfs `core_cpus_list` values; unlike `/proc/cpuinfo`, this topology exists on
 * x64 and arm64 alike. Apple Silicon has no SMT, so cores equal logical CPUs there.
 */
async function getPhysicalCoreCount(): Promise<number | undefined> {
	const threads = os.cpus().length;
	if (process.platform === "darwin" && os.arch() === "arm64") return threads;
	if (process.platform !== "linux") return undefined;
	try {
		const lists = await Promise.all(
			Array.from({ length: threads }, (_, cpu) =>
				Bun.file(`/sys/devices/system/cpu/cpu${cpu}/topology/core_cpus_list`).text(),
			),
		);
		return new Set(lists.map(list => list.trim())).size;
	} catch (error) {
		logger.debug("Could not read CPU topology", { error: String(error) });
		return undefined;
	}
}

/** Hardware facts, not process limits: CPU affinity is deliberately ignored. RAM is usable memory in GiB. */
function formatHardware(physicalCores: number | undefined): string {
	const threads = os.cpus().length;
	const ramGib = Number((os.totalmem() / 1024 ** 3).toFixed(1));
	const cpu =
		physicalCores === undefined
			? `${threads} threads`
			: physicalCores === threads
				? `${physicalCores} cores`
				: `${physicalCores} cores · ${threads} threads`;
	return `${cpu} · ${ramGib} GiB RAM`;
}

// Tailscale pairs its 100.64.0.0/10 IPv4 with an IPv6 from its fixed ULA prefix on the same interface.
// Matching that prefix, not `utun*` or the CGNAT range, keeps macOS VPNs such as Cloudflare WARP
// (also CGNAT on utun) and carrier CGNAT from being mislabeled as tailnet addresses. The `tailscale*`
// name covers Linux hosts with IPv6 disabled, where the ULA address cannot be assigned.
const TAILSCALE_ULA_PREFIX = "fd7a:115c:a1e0:";

/** Tailnet IPv4 only; sorted so OS interface order never changes the cached project block. */
function getTailscaleIpv4(): string[] {
	const addresses: string[] = [];
	for (const [name, entries = []] of Object.entries(os.networkInterfaces())) {
		const isTailscale =
			/^tailscale/i.test(name) ||
			entries.some(entry => entry.family === "IPv6" && entry.address.startsWith(TAILSCALE_ULA_PREFIX));
		if (!isTailscale) continue;
		for (const entry of entries) {
			if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
		}
	}
	return addresses.sort();
}

/**
 * MOMP adds compact host identity, tailnet address, hardware, and timezone without reviving removed GPU probes.
 * Upstream's (Linux) cgroup limits follow the hardware line, since containers hide them from `free`/`nproc`.
 */
function getEnvironmentInfo(
	distroName: string | undefined,
	physicalCores: number | undefined,
): Array<{ label: string; value: string }> {
	const system = `${os.type()} ${os.release()} · ${os.arch()}`;
	const tailscale = getTailscaleIpv4();
	return [
		{ label: "Identity", value: `${os.userInfo().username}@${os.hostname()}` },
		...(tailscale.length > 0 ? [{ label: "Tailscale", value: tailscale.join(", ") }] : []),
		{ label: "Hardware", value: formatHardware(physicalCores) },
		...describeResourceLimits(
			os.platform() === "linux" ? readCgroupLimits() : {},
			os.totalmem(),
			os.availableParallelism(),
		),
		{ label: "OS", value: distroName ? `${distroName} · ${system}` : system },
		{ label: "Timezone", value: Intl.DateTimeFormat().resolvedOptions().timeZone },
	];
}

/**
 * Workstation entries for the cgroup `limits` below the host's memory and CPU count: inside a container
 * `free` and `nproc` show the host's, so a model sizing a computation by them runs out of memory or crawls.
 */
export function describeResourceLimits(
	limits: CgroupLimits,
	hostMemoryBytes: number,
	hostCpus: number,
): Array<{ label: string; value: string }> {
	const entries: Array<{ label: string; value: string }> = [];
	if (limits.memoryBytes !== undefined && limits.memoryBytes < hostMemoryBytes) {
		entries.push({
			label: "Memory limit",
			value: `${formatBytes(limits.memoryBytes)} (cgroup; free/meminfo show the host's ${formatBytes(hostMemoryBytes)})`,
		});
	}
	if (limits.cpuCores !== undefined && limits.cpuCores < hostCpus) {
		const cores = Number(limits.cpuCores.toFixed(2));
		entries.push({
			label: "CPU limit",
			value: `${cores} ${cores === 1 ? "core" : "cores"} (cgroup quota; nproc shows ${hostCpus})`,
		});
	}
	return entries;
}

/**
 * Absolute SDK prompt file paths, re-read on every prompt rebuild. Unset fields fall back to the
 * session's literal prompt options; an unset append also falls back to discovered APPEND_SYSTEM.md.
 * The MOMP CLI selects SYSTEM.md / SYSTEM.template.md sources itself and never sets these.
 */
export interface PromptFiles {
	systemPromptFile?: string;
	systemPromptTemplateFile?: string;
	appendSystemPromptFile?: string;
}

/** Project, then user `APPEND_SYSTEM.md` with `@path` imports expanded; undefined when neither exists. */
export async function loadDiscoveredAppendSystemPrompt(): Promise<string | undefined> {
	const file =
		findConfigFile("APPEND_SYSTEM.md", { user: false }) ?? findConfigFile("APPEND_SYSTEM.md", { user: true });
	return await resolvePromptInput(file, "append system prompt", { expandAtImports: true });
}

/** Unlike literal prompt inputs, explicit template paths never fall back to inline text. */
export async function loadSystemPromptTemplateFile(filePath: string): Promise<string> {
	const text = await Bun.file(filePath).text();
	if (!text.trim()) {
		throw new Error(`System prompt template must not be empty: ${filePath}`);
	}
	return text;
}

export interface SystemPromptSourceDiscovery {
	rawPath?: string;
	templatePath?: string;
	suppressedTemplatePath?: string;
	appendPath?: string;
}

/**
 * Directory whose project config bases own prompt sources: the parent of the nearest non-empty `.omp`, else `cwd`.
 * Reusing the native SYSTEM.md capability walk-up keeps a nested cwd from silently selecting user-level sources.
 */
async function resolveProjectPromptRoot(cwd: string): Promise<string> {
	const nearest = await findNearestProjectConfigDir({ cwd, home: os.homedir(), repoRoot: await findRepoRoot(cwd) });
	return nearest ? path.dirname(nearest.dir) : cwd;
}

/** Select effective raw, template, and append prompt sources using project-before-user precedence. */
export async function discoverSystemPromptSources(cwd: string): Promise<SystemPromptSourceDiscovery> {
	const projectRoot = await resolveProjectPromptRoot(cwd);
	const projectRaw = findConfigFile("SYSTEM.md", { user: false, cwd: projectRoot });
	const projectTemplate = findConfigFile("SYSTEM.template.md", {
		user: false,
		cwd: projectRoot,
		includeDanglingSymlinks: true,
	});
	// APPEND_SYSTEM.md keeps upstream's cwd-only config-base lookup.
	const appendPath =
		findConfigFile("APPEND_SYSTEM.md", { user: false, cwd }) ??
		findConfigFile("APPEND_SYSTEM.md", { project: false, cwd });
	if (projectRaw) {
		return {
			rawPath: projectRaw,
			suppressedTemplatePath: projectTemplate,
			appendPath,
		};
	}
	if (projectTemplate) {
		return { templatePath: projectTemplate, appendPath };
	}

	const userRaw = findConfigFile("SYSTEM.md", { project: false, cwd });
	const userTemplate = findConfigFile("SYSTEM.template.md", {
		project: false,
		cwd,
		includeDanglingSymlinks: true,
	});
	if (userRaw) {
		return {
			rawPath: userRaw,
			suppressedTemplatePath: userTemplate,
			appendPath,
		};
	}
	return { templatePath: userTemplate, appendPath };
}

/** Select the child base template using project-before-user precedence. */
export async function discoverSubagentBaseSystemPromptTemplate(cwd: string): Promise<string | undefined> {
	const projectRoot = await resolveProjectPromptRoot(cwd);
	return (
		findConfigFile("SYSTEM.template.md", { user: false, cwd: projectRoot, includeDanglingSymlinks: true }) ??
		findConfigFile("SYSTEM.template.md", { project: false, cwd, includeDanglingSymlinks: true })
	);
}

/** Select the child wrapper template using project-before-user precedence. */
export async function discoverSubagentSystemPromptTemplate(cwd: string): Promise<string | undefined> {
	const projectRoot = await resolveProjectPromptRoot(cwd);
	return (
		findConfigFile("SUBAGENT-SYSTEM.template.md", {
			user: false,
			cwd: projectRoot,
			includeDanglingSymlinks: true,
		}) ?? findConfigFile("SUBAGENT-SYSTEM.template.md", { project: false, cwd, includeDanglingSymlinks: true })
	);
}

/** Discover TITLE_SYSTEM.md file for automatic session-title prompt overrides */
export function discoverTitleSystemPromptFile(cwd?: string): string | undefined {
	const projectPath = findConfigFile("TITLE_SYSTEM.md", { user: false, cwd });
	if (projectPath) {
		return projectPath;
	}
	const globalPath = findConfigFile("TITLE_SYSTEM.md", { user: true, cwd });
	if (globalPath) {
		return globalPath;
	}
	return undefined;
}

interface ResolvePromptInputOptions {
	strictTemplateFile?: boolean;
	/** Expand `@path` imports when the input is read from a file. Literal strings are never expanded. */
	expandAtImports?: boolean;
}

/** Resolve input as file path or literal string. */
export async function resolvePromptInput(
	input: string | undefined,
	description: string,
	options: ResolvePromptInputOptions = {},
): Promise<string | undefined> {
	if (input === undefined) return undefined;
	if (options.strictTemplateFile && input.trim().length === 0) {
		throw new Error(`${description} must not be empty`);
	}
	if (input.length === 0) return undefined;
	if (input.includes("\n")) return input;

	let content: string;
	try {
		content = await Bun.file(input).text();
	} catch (error) {
		if (options.strictTemplateFile && (!isEnoent(error) || path.isAbsolute(input))) {
			throw new Error(`Could not read ${description} file: ${input}`, { cause: error });
		}
		if (!hasFsCode(error, "ENAMETOOLONG") && !isEnoent(error)) {
			logger.warn(`Could not read ${description} file`, { path: input, error: String(error) });
		}
		return input;
	}
	if (options.strictTemplateFile && content.trim().length === 0) {
		throw new Error(`${description} file must not be empty: ${input}`);
	}
	return options.expandAtImports ? await expandAtImports(content, input) : content;
}

export interface LoadContextFilesOptions {
	/** Working directory to start walking up from. Default: getProjectDir() */
	cwd?: string;
	/** Disabled extension IDs to honor instead of the process-global settings. */
	disabledExtensions?: string[];
	/** File path replacing discovered user-level context while retaining project discovery. */
	userAgentsFile?: string;
}

/**
 * Deduplicate context files by paragraph containment.
 *
 * Files are sorted by depth descending (farther from cwd first) so that a
 * file is omitted only when a more-authoritative (closer-to-cwd) file
 * contains its entire normalized paragraph sequence as a contiguous run.
 * This makes the function self-contained — it does not rely on callers
 * pre-sorting the array, which matters because some callers concatenate
 * independently sorted workspace roots where array position does not reflect
 * authority. Files whose paragraphs are merely paraphrased or interleaved are
 * kept — containment is exact after normalization, not fuzzy.
 *
 * @internal Exported for testing.
 */
export function dedupeContainedContextFiles(
	contextFiles: Array<{ path: string; content: string; depth?: number }>,
): Array<{ path: string; content: string; depth?: number }> {
	// Sort by depth descending: higher depth (farther from cwd, less
	// authoritative) first, lower depth (closer to cwd, more authoritative)
	// last. Stable sort preserves caller order among equal-depth files.
	const sorted = [...contextFiles].sort((a, b) => {
		const depthA = a.depth ?? Number.POSITIVE_INFINITY;
		const depthB = b.depth ?? Number.POSITIVE_INFINITY;
		return depthB - depthA;
	});
	const blocks = sorted.map(file => splitComparablePromptBlocks(file.content));
	return sorted.filter(
		(_file, index) =>
			!blocks.some(
				(candidateBlocks, candidateIndex) =>
					candidateIndex > index && promptBlocksContain(candidateBlocks, blocks[index]),
			),
	);
}

async function resolveExplicitPromptFilePath(
	input: string,
	resolvedCwd: string,
	flag: "--agents-file" | "--system-template",
	label: "AGENTS file" | "System template",
	pathLabel: "AGENTS" | "System template",
): Promise<string> {
	if (input.length === 0) {
		throw new Error(`${flag} requires a non-empty path`);
	}

	const resolvedPath = path.resolve(resolvedCwd, expandTilde(input));
	let stat: fs.Stats;
	try {
		stat = await fs.promises.stat(resolvedPath);
	} catch (error) {
		if (isEnoent(error)) {
			throw new Error(`${label} not found: ${resolvedPath}`);
		}
		throw new Error(`Could not read ${label} ${resolvedPath}: ${String(error)}`);
	}
	if (!stat.isFile()) {
		throw new Error(`${pathLabel} path is not a regular file: ${resolvedPath}`);
	}
	return resolvedPath;
}

/** Resolve and validate a process-scoped Handlebars system template path. */
export function resolveSystemPromptTemplatePath(input: string, resolvedCwd: string): Promise<string> {
	return resolveExplicitPromptFilePath(input, resolvedCwd, "--system-template", "System template", "System template");
}

async function loadExplicitUserAgentsFile(input: string, resolvedCwd: string): Promise<ContextFileEntry> {
	const resolvedPath = await resolveExplicitPromptFilePath(
		input,
		resolvedCwd,
		"--agents-file",
		"AGENTS file",
		"AGENTS",
	);

	let content: string;
	try {
		content = await Bun.file(resolvedPath).text();
	} catch (error) {
		throw new Error(`Could not read AGENTS file ${resolvedPath}: ${String(error)}`, { cause: error });
	}
	if (!content.trim()) {
		throw new Error(`AGENTS file must not be empty: ${resolvedPath}`);
	}
	return {
		path: resolvedPath,
		content,
		depth: undefined,
		kind: "agents-md",
	};
}

/** Explicit --agents-file overrides remain AGENTS context despite arbitrary filenames. */
export function withoutAgentsMd<T extends { path: string }>(files: T[]): T[] {
	return files.filter(file => !isAgentsContextFile(file));
}

/**
 * Load all project context files using the capability API.
 * Returns {path, content, depth} entries for all discovered context files.
 * Files are sorted by depth (descending) so files closer to cwd appear last/more prominent.
 */
export async function loadProjectContextFiles(
	options: LoadContextFilesOptions & { projectOnly?: boolean } = {},
): Promise<ContextFileEntry[]> {
	const resolvedCwd = options.cwd ?? getProjectDir();

	const result = await loadCapability(contextFileCapability.id, {
		cwd: resolvedCwd,
		disabledExtensions: options.disabledExtensions,
	});
	const contextFiles: ContextFileEntry[] = (result.items as ContextFile[])
		.filter(
			contextFile => contextFile.level !== "user" || (!options.projectOnly && options.userAgentsFile === undefined),
		)
		.map(contextFile => ({
			path: contextFile.path,
			content: contextFile.content,
			depth: contextFile.depth,
		}));
	if (options.userAgentsFile !== undefined) {
		contextFiles.push(await loadExplicitUserAgentsFile(options.userAgentsFile, resolvedCwd));
	}

	// Materialize ContextFile items, expanding any `@path/to/file` includes
	// in their content. The expansion uses the file's own directory as the
	// resolution base so relative imports work the same way Claude Code,
	// Goose, and other tools document.
	const files: ContextFileEntry[] = await Promise.all(
		contextFiles.map(async contextFile => ({
			...contextFile,
			content: await expandAtImports(contextFile.content, contextFile.path),
		})),
	);

	// Sort by depth (descending): higher depth (farther from cwd) comes first,
	// so files closer to cwd appear later and are more prominent
	files.sort((a, b) => {
		const depthA = a.depth ?? -1;
		const depthB = b.depth ?? -1;
		return depthB - depthA;
	});

	return dedupeContainedContextFiles(files);
}

/**
 * Load the effective system prompt customization from SYSTEM.md.
 * Project-level SYSTEM.md overrides user-level SYSTEM.md.
 */
export async function loadSystemPromptFiles(options: LoadContextFilesOptions = {}): Promise<string | null> {
	const resolvedCwd = options.cwd ?? getProjectDir();

	const result = await loadCapability<SystemPromptFile>(systemPromptCapability.id, { cwd: resolvedCwd });

	if (result.items.length === 0) return null;

	const projectLevel = result.items.find(item => item.level === "project");
	if (projectLevel) {
		return projectLevel.content;
	}

	const userLevel = result.items.find(item => item.level === "user");
	return userLevel?.content ?? null;
}

export const DEFAULT_SYSTEM_PROMPT_TOOL_NAMES = ["read", "bash", "edit", "write"] as const;

export interface SystemPromptToolMetadata {
	label: string;
	description: string;
	/** Tool name the model sees on the provider wire. Defaults to the internal tool name. */
	wireName?: string;
	/** Tool parameters schema (Zod or JSON Schema), fed to the verbose inventory renderer. */
	parameters?: TSchema;
	/** Illustrative examples rendered into the verbose inventory. */
	examples?: readonly ToolExample[];
	/** Whether this concrete tool can read `skill://` instruction content. */
	readsSkillUris?: boolean;
}

export type SystemPromptToolMetadataProjection =
	| {
			mode: "compact";
			toolNames: readonly string[];
			overrides?: Partial<Record<string, Partial<SystemPromptToolMetadata>>>;
	  }
	| {
			mode: "full";
			overrides?: Partial<Record<string, Partial<SystemPromptToolMetadata>>>;
	  };

export function buildSystemPromptToolMetadata(
	tools: Map<string, AgentTool>,
	overrides: Partial<Record<string, Partial<SystemPromptToolMetadata>>> = {},
): Map<string, SystemPromptToolMetadata> {
	return projectSystemPromptToolMetadata(tools, { mode: "full", overrides });
}

/** Whether a tool can read `skill://` instruction content.
 *
 * Shared by initial prompt construction and mid-session skill notices so both
 * consult declared capability instead of the tool name. Accepts live tools
 * (`AgentTool` declares the `readsSkillUris` capability) and projected
 * metadata (`SystemPromptToolMetadata`). Accepts `undefined`/`null` (missing
 * registry/metadata entries) and returns `false` for them. */
export function toolReadsSkillUris(
	tool: Pick<AgentTool, "readsSkillUris"> | SystemPromptToolMetadata | undefined | null,
): boolean {
	return tool != null && tool.readsSkillUris === true;
}

/** Builds a mode-specific metadata snapshot for internal prompt assembly. */
export function projectSystemPromptToolMetadata(
	tools: Map<string, AgentTool>,
	projection: SystemPromptToolMetadataProjection,
): Map<string, SystemPromptToolMetadata> {
	const metadata = new Map<string, SystemPromptToolMetadata>();
	const addTool = (name: string, tool: AgentTool): void => {
		const override = projection.overrides?.[name];
		const labelValue = override?.label ?? tool.label;
		const wireNameValue = override?.wireName ?? tool.customWireName;
		const metadataEntry: SystemPromptToolMetadata = {
			label: typeof labelValue === "string" ? labelValue : "",
			description: "",
			wireName: typeof wireNameValue === "string" ? wireNameValue : undefined,
		};

		if (projection.mode === "full") {
			const descriptionValue = override?.description ?? tool.description;
			metadataEntry.description = typeof descriptionValue === "string" ? descriptionValue : "";
			metadataEntry.parameters = tool.parameters;
			metadataEntry.examples = tool.examples;
		}
		if ((override?.readsSkillUris ?? toolReadsSkillUris(tool)) === true) metadataEntry.readsSkillUris = true;

		metadata.set(name, metadataEntry);
	};

	if (projection.mode === "compact") {
		for (const name of projection.toolNames) {
			const tool = tools.get(name);
			if (tool) addTool(name, tool);
		}
	} else {
		for (const [name, tool] of tools) addTool(name, tool);
	}

	return metadata;
}

export interface BuildSystemPromptOptions {
	/** Raw custom prompt content or path rendered through the bundled custom system prompt template. */
	customPrompt?: string;
	/** System prompt template content or path replacing the bundled block-0 template. */
	systemPromptTemplate?: string;
	/** Validated source snapshot; retains systemPromptTemplate as its diagnostic path. */
	resolvedSystemPromptTemplate?: string;
	/** Already-loaded custom system prompt text; bypasses path resolution. */
	resolvedCustomPrompt?: string;
	/**
	 * Compiled `systemPromptTemplates` setting, matched against `model`. The selected file replaces
	 * only the bundled default and is read only then: every raw or template source selected for block 0
	 * wins. Unlike a selected MOMP template, a missing, empty, or invalid file warns and keeps the bundled prompt.
	 */
	modelSystemPromptTemplates?: readonly ModelPatternEntry<string>[];
	/**
	 * `modelInstructions` resolved for `model`. Each text lands at its named anchor; an anchor the
	 * selected template lacks, and `append`, place it after the append text in the project block.
	 */
	modelInstructions?: readonly ModelInstruction[];
	/** Tools to include in prompt. */
	tools?: Map<string, SystemPromptToolMetadata>;
	/** Tool names to include in prompt. */
	toolNames?: string[];
	/** Raw text to append to system prompt. */
	appendSystemPrompt?: string;
	/** Already-loaded append prompt text; bypasses path resolution. */
	resolvedAppendSystemPrompt?: string;
	/** Source-attributed internal append prompt pieces. */
	appendSystemPromptParts?: AppendSystemPromptPart[];
	/** Inline full tool descriptors in the system prompt. Default: false */
	inlineToolDescriptors?: boolean;
	/**
	 * Whether provider-native tool calling is active (no owned/in-band syntax).
	 * When true and `inlineToolDescriptors` is false, the inventory renders as a
	 * compact tool-name list; otherwise it renders the full Harmony-style
	 * `namespace functions { … }` catalog. Default: true
	 */
	nativeTools?: boolean;
	/** Skills settings for discovery. */
	skillsSettings?: SkillsSettings;
	/** Working directory. Default: getProjectDir() */
	cwd?: string;
	/** Additional workspace directories beyond cwd (multi-root), absolute. Injected into the project prompt. */
	additionalWorkspaceRoots?: string[];
	/** Pre-loaded context files (skips discovery if provided). */
	contextFiles?: Array<{ path: string; content: string; depth?: number }>;
	/** Load no context files beyond `contextFiles`: none for additional workspace roots, no nested AGENTS.md list. */
	noContextFiles?: boolean;
	/** Drop every context file named `AGENTS.md`, including ones discovered for additional workspace roots. */
	excludeAgentsMd?: boolean;
	/** Skills provided directly to system prompt construction. */
	skills?: readonly Skill[];
	/** Skill names extensions hid from the `<skills>` listing (`ctx.hideSkill`); still loadable. */
	hiddenSkills?: ReadonlySet<string>;
	/** Pre-loaded rulebook rules (descriptions, excluding TTSR and always-apply). */
	rules?: Array<{ name: string; description?: string; path: string; globs?: string[] }>;
	/** Intent field name injected into every tool schema. If set, explains the field in the prompt. */
	intentField?: string;
	/** Guidance line explaining the intent field; `PI_INTENT_PROMPT` overrides it. Unset: the template's default. */
	intentGuidance?: string;
	/** Encourage the agent to delegate via tasks unless changes are trivial. */
	eagerTasks?: boolean;
	/** When true, the Eager Tasks section uses the hard MUST/ONLY wording (`task.eager: always`) rather than the softer `preferred` nudge. */
	eagerTasksAlways?: boolean;
	/** Whether `task.batch` is enabled; selects the centralized delegation guidance's call shape. */
	taskBatch?: boolean;
	/** Whether IRC-backed parallel coordination can be included in delegation policy. */
	taskIrcEnabled?: boolean;
	/** Whether the read-only `scout` subagent is spawnable (not disabled, allowed by spawn policy). Defaults to true. */
	scoutAvailable?: boolean;
	/** Active model's delegation appetite (catalog `delegation-bias` axis); selects the Delegation section's wording. Default: `balanced`. */
	delegationBias?: DelegationBias;

	/** Rules with alwaysApply=true — their full content is injected into the prompt. */
	alwaysApplyRules?: AlwaysApplyRule[];
	/** Whether the user can introduce secrets; enables the placeholder rule before the first registration. */
	secretsEnabled?: boolean;
	/** Spotlight's result-shaping notice (`SHAPE_RULE`), rendered under Tool I/O; omitted when Spotlight is off. */
	resultShaping?: string;
	/** Pre-loaded workspace tree (skips discovery if provided). May be a Promise to allow early kick-off. */
	workspaceTree?: WorkspaceTree | Promise<WorkspaceTree>;
	/** Active `memory.backend` id; undefined when memory is off. */
	memoryBackend?: string;
	/** Whether the read-only security:// resource namespace is active. */
	securityEnabled?: boolean;
	/** Whether the user approves `cfg://` writes for this session; gates advertising `cfg://`. */
	settingsApproval?: boolean;
	/** Advertise cross-instance agent addressing. */
	crossInstanceAgents?: boolean;
	/** `agent://` writes (messages) reach other agents; false hides the messaging guidance. Default: true. */
	agentMessaging?: boolean;
	/** The session may read MCP resources; false hides `mcp://`. Default: true. */
	mcpUriAccess?: boolean;
	/**
	 * Eval preludes advertised by this prompt. Each prelude's `guidance` is
	 * appended as its own block after the rendered template, so custom templates
	 * keep it; names also set the `browserEnabled`/`computerEnabled` template flags.
	 */
	evalPreludes?: readonly Pick<EvalPreludeDefinition, "name" | "guidance">[];
	/** Active model identifier (e.g. "anthropic/claude-opus-4") surfaced in the workstation block. */
	model?: string;
	/** Whether to surface `model` in the workstation block. Default: true. */
	includeModelInPrompt?: boolean;
	/** Personality preset rendered into the default system prompt. "none" omits the block. Default: "default" */
	personality?: Personality;
	/**
	 * Whether a reader sees the reply rendered (TUI, RPC/ACP clients): keeps the LaTeX/color formatting line. False
	 * for a print run, whose reply is read as plain text. Default: true
	 */
	interactiveChrome?: boolean;
	/** Whether to include the workspace directory tree in the system prompt. Default: false */
	includeWorkspaceTree?: boolean;
	/** Whether Mermaid fenced blocks render as terminal ASCII diagrams. Default: true */
	renderMermaid?: boolean;
	/** Whether the reader's UI draws ```svg fences as themed images, so the prompt invites figures. Default: false */
	renderSvg?: boolean;
	/** Whether the reader's UI draws `<img>` pictures and `<iframe>` page screenshots, so the prompt offers them. Default: false */
	renderEmbeds?: boolean;
	/** Whether the reader's UI charts numeric Markdown tables, so the prompt routes data to tables and forbids duplicate charts. Default: false */
	autoGraph?: boolean;
	/** Whether the reader's UI draws `:::` directive blocks (callouts, folds, tabs, columns), so the prompt offers them. Default: false */
	renderBlocks?: boolean;
	/** Whether this UI session supports opt-in foreground spans. Omitted means disabled. */
	textColors?: boolean;
	/** Whether the TUI lifts an opening emoji into a reaction badge on the user's message. Default: false */
	reactions?: boolean;
	/** Pre-resolved nested active repo context. Undefined resolves from cwd. */
	activeRepoContext?: ActiveRepoContext | null;
	/** Tools mounted as commands; renders the Tool Commands section when non-empty. `dynamic` marks external commands whose summary is third-party metadata. */
	mountedCommands?: Array<{ name: string; summary: string; dynamic?: boolean }>;
	/** Inlined `--help` sections and the one-line catalog for mounted commands. */
	toolCommandDocs?: string;
	/** Whether Auto-QA grievance reporting is enabled; renders the `report_issue` note. */
	autoQaEnabled?: boolean;
	/** ovnfs command when its binary is found (`ovnfsCommand`); renders the separate-checkout guidance. */
	ovnfs?: string;
	/**
	 * Whether this prompt is for a subagent session. Replaces the Verify workflow with a hand-off:
	 * the main agent verifies once after all subagents land, so parallel children don't storm the CPU.
	 */
	subagent?: boolean;
	/** Capture source-attributed dynamic fragments for prompt inspection. Default: false. */
	captureDynamicParts?: boolean;
}

export const PROVIDER_CALL_PROMPT_SOURCE = "provider-call";

export type DynamicPromptPartSource =
	| "system-prompt.md"
	| "custom-system-prompt.md"
	| "project-prompt.md"
	| "workspace-prompt.md"
	| "active-repo-context.md"
	| "SYSTEM.md"
	| "SYSTEM.template.md"
	| "subagent-system-prompt.md"
	| "SUBAGENT-SYSTEM.template.md"
	| "memory"
	| "mcp"
	| "auto-learn"
	| "append-system-prompt"
	| typeof PROVIDER_CALL_PROMPT_SOURCE;

export interface DynamicPromptPart {
	id: string;
	source: DynamicPromptPartSource;
	providerBlockIndex: number;
	/** Disjoint rendered segments when the source contributes to multiple prompt locations. */
	segments?: string[];
	text: string;
}

export interface AppendSystemPromptPart {
	id: string;
	source: "memory" | "mcp" | "auto-learn" | "append-system-prompt";
	text: string;
}

/** Result of building provider-facing system prompt messages. */
export interface BuildSystemPromptResult {
	/** Ordered system prompt blocks. Providers should preserve entries as distinct messages/blocks. */
	systemPrompt: string[];
	/** Context files and skills located in `systemPrompt`; absent for prompts not built from templates. */
	sources?: SystemPromptSources;
	/**
	 * Names of mounted commands whose catalog section this prompt renders.
	 * Empty/undefined when no catalog was emitted (no mounted commands, or a custom
	 * prompt template that omits the section). Lets the session fold these commands
	 * into its announced-mount baseline so a same-turn mount notice does not re-list
	 * a catalog the prompt already carries (issue #7139).
	 */
	toolCommandCatalogNames?: readonly string[];
	/** Tool catalog block 0 renders; undefined when omitted. */
	toolCatalog?: RenderedToolCatalog;
	/** Source-attributed dynamic prompt fragments for debug inspection. */
	dynamicParts: DynamicPromptPart[];
}

/** The tool catalog (`toolInventory`) a prompt renders: every tool's description and parameters. */
export interface RenderedToolCatalog {
	/** Rendered catalog text. */
	readonly text: string;
	/** Metadata each entry was rendered from, by internal tool name. */
	readonly tools: ReadonlyMap<string, InbandTool>;
}

interface CounterfactualPromptPartProbe {
	id: string;
	without: (data: prompt.TemplateContext) => prompt.TemplateContext;
}

interface RenderedPromptBlock extends prompt.TrackedRender {
	dynamicParts: DynamicPromptPart[];
}

const TOOL_PRIORITY_NAMES: Record<string, true> = {
	read: true,
	edit: true,
	write: true,
	lsp: true,
	grep: true,
	glob: true,
	bash: true,
};
const AST_TOOL_NAMES: Record<string, true> = { ast_grep: true, ast_edit: true };
const TASK_TOOL_NAMES: Record<string, true> = { task: true };

function withoutTools(data: prompt.TemplateContext, excluded: Readonly<Record<string, true>>): prompt.TemplateContext {
	const tools = Array.isArray(data.tools)
		? data.tools.filter((tool): tool is string => typeof tool === "string" && excluded[tool] !== true)
		: [];
	return { ...data, tools };
}

const SYSTEM_PROMPT_PART_PROBES: readonly CounterfactualPromptPartProbe[] = [
	{ id: "mermaid", without: data => ({ ...data, renderMermaid: false }) },
	{ id: "svg", without: data => ({ ...data, renderSvg: false }) },
	{ id: "table-charts", without: data => ({ ...data, autoGraph: false }) },
	{ id: "text-colors", without: data => ({ ...data, textColors: false }) },
	{ id: "skills", without: data => ({ ...data, skills: [] }) },
	{ id: "always-apply-rules", without: data => ({ ...data, alwaysApplyRules: [] }) },
	{ id: "rules", without: data => ({ ...data, rules: [] }) },
	{ id: "tool-inventory", without: data => ({ ...data, toolInfo: [] }) },
	{ id: "intent-tracing", without: data => ({ ...data, intentTracing: false }) },
	{ id: "secrets", without: data => ({ ...data, secretsEnabled: false }) },
	{ id: "tool-priority", without: data => withoutTools(data, TOOL_PRIORITY_NAMES) },
	{ id: "ast-tools", without: data => withoutTools(data, AST_TOOL_NAMES) },
	{ id: "eager-tasks", without: data => withoutTools(data, TASK_TOOL_NAMES) },
	{
		id: "tool-commands",
		without: data => ({ ...data, mountedCommands: [], toolCommandDocs: "" }),
	},
];

const CUSTOM_PROMPT_PART_PROBES: readonly CounterfactualPromptPartProbe[] = [
	{ id: "append-prompt", without: data => ({ ...data, appendPrompt: "" }) },
	{ id: "context-files", without: data => ({ ...data, contextFiles: [] }) },
	{ id: "skills", without: data => ({ ...data, skills: [] }) },
	{ id: "always-apply-rules", without: data => ({ ...data, alwaysApplyRules: [] }) },
	{ id: "rules", without: data => ({ ...data, rules: [] }) },
	{ id: "secrets", without: data => ({ ...data, secretsEnabled: false }) },
];

const PROJECT_PROMPT_PART_PROBES: readonly CounterfactualPromptPartProbe[] = [
	{ id: "workstation", without: data => ({ ...data, environment: [], model: "" }) },
	{ id: "context-files", without: data => ({ ...data, contextFiles: [] }) },
	{ id: "dir-context", without: data => ({ ...data, agentsMdSearch: { files: [] } }) },
	{ id: "cwd-date", without: data => ({ ...data, cwd: "", date: "" }) },
	{ id: "append-prompt", without: data => ({ ...data, appendPrompt: "" }) },
];

const WORKSPACE_PROMPT_PART_PROBES: readonly CounterfactualPromptPartProbe[] = [
	{ id: "workspace-tree", without: data => ({ ...data, includeWorkspaceTree: false }) },
	{ id: "active-repo-context", without: data => ({ ...data, activeRepoContext: "" }) },
];

function addDynamicPart(
	parts: DynamicPromptPart[],
	part: Omit<DynamicPromptPart, "text">,
	text: string,
	renderedBlock: string,
): void {
	const normalized = normalizePromptBlock(text);
	if (!normalized) return;
	if (!renderedBlock.includes(normalized)) {
		throw new Error(
			`Dynamic prompt part "${part.id}" (${part.source}) is not present in provider block ${part.providerBlockIndex}`,
		);
	}
	parts.push({ ...part, text: normalized });
}

function counterfactualSegments(rendered: string, without: string): string[] {
	return diffLines(`${without}\n`, `${rendered}\n`)
		.filter(change => change.added)
		.map(change => normalizePromptBlock(change.value))
		.filter(segment => segment.length > 0);
}

/**
 * Renders one provider block through the tracked renderer so context-file and skill ranges stay known,
 * and optionally captures counterfactual dynamic parts. Counterfactual renders only diff text, so they
 * use the untracked renderer.
 */
function renderInspectablePromptBlock(
	template: string,
	data: prompt.TemplateContext,
	source: DynamicPromptPartSource,
	providerBlockIndex: number,
	trimOutput = false,
	captureDynamicParts = false,
	probes: readonly CounterfactualPromptPartProbe[] = [],
	trackedItems: readonly object[] = [],
	renderOptions?: prompt.RenderOptions,
	anchoredInstructions: readonly ModelInstruction[] = [],
): RenderedPromptBlock {
	// Track the assembled document so inspection and the provider see the same slot placement.
	const render = (context: prompt.TemplateContext, items: readonly object[]) => {
		const document = prompt.doc(template, context, renderOptions);
		if (source === "project-prompt.md" && typeof context.appendPrompt === "string" && context.appendPrompt) {
			document.block("append").append(context.appendPrompt);
		}
		for (const { at, text } of anchoredInstructions) document.block(at).append(text);
		return prompt.renderDocumentTracked(document, items);
	};
	const tracked = render(data, trackedItems);
	const { text, ranges } = trimOutput ? trimTracked(tracked) : tracked;
	if (!captureDynamicParts) return { text, ranges, dynamicParts: [] };

	const dynamicParts: DynamicPromptPart[] = [];
	for (const probe of probes) {
		const withoutRendered = render(probe.without(data), []).text;
		const withoutText = trimOutput ? withoutRendered.trim() : withoutRendered;
		const segments = counterfactualSegments(text, withoutText);
		if (segments.length === 0) continue;
		const partText = segments.length === 1 ? segments[0] : segments.join("\n\n");
		dynamicParts.push({
			id: probe.id,
			source,
			providerBlockIndex,
			text: partText,
			...(segments.length > 1 ? { segments } : {}),
		});
	}
	return { text, ranges, dynamicParts };
}

/** Splits instructions into those `template` declares an anchor for and the rest, retargeted at the project block's append slot. */
function placeModelInstructions(
	template: string,
	instructions: readonly ModelInstruction[],
): { anchored: ModelInstruction[]; unplaced: ModelInstruction[] } {
	if (instructions.length === 0) return { anchored: [], unplaced: [] };
	const anchors = prompt.blocks(template);
	const anchored: ModelInstruction[] = [];
	const unplaced: ModelInstruction[] = [];
	for (const instruction of instructions) {
		if (instruction.at !== "append" && anchors.has(instruction.at)) anchored.push(instruction);
		else unplaced.push({ at: "append", text: instruction.text });
	}
	return { anchored, unplaced };
}

type SourceIdentity = Pick<SystemPromptSource, "id" | "kind" | "label" | "path">;

/** Drops the leading whitespace `String.trim` removes, shifting ranges with it. */
function trimTracked(rendered: prompt.TrackedRender): prompt.TrackedRender {
	const text = rendered.text.trim();
	const lead = rendered.text.length - rendered.text.trimStart().length;
	if (lead === 0) return { text, ranges: rendered.ranges };
	return {
		text,
		ranges: rendered.ranges.map(ranges =>
			ranges
				.filter(range => range.start >= lead)
				.map(range => ({ start: range.start - lead, end: range.end - lead })),
		),
	};
}

/** One source per tracked occurrence in `rendered`, which was built as block `block`. */
function trackedSources(
	rendered: prompt.TrackedRender,
	block: number,
	identities: readonly SourceIdentity[],
): SystemPromptSource[] {
	return rendered.ranges.flatMap((ranges, index) =>
		ranges.map(({ start, end }, occurrence) => ({
			...identities[index]!,
			id: occurrence === 0 ? identities[index]!.id : `${identities[index]!.id}-${occurrence + 1}`,
			block,
			start,
			end,
		})),
	);
}

/**
/**
 * Read the `systemPromptTemplates` file matched by `model`. Upstream treats it as optional
 * discovered input: a missing or empty file warns and keeps the bundled prompt.
 */
async function loadModelSystemPromptTemplate(
	entries: readonly ModelPatternEntry<string>[],
	model: string | undefined,
): Promise<string | undefined> {
	const templatePath = matchModelPattern(entries, model);
	if (templatePath === undefined) return undefined;
	const templateFile = expandTilde(templatePath);
	try {
		const content = await Bun.file(templateFile).text();
		if (content.trim()) return content;
		logger.warn("Ignoring empty systemPromptTemplates template; using the bundled prompt", {
			model,
			path: templateFile,
		});
	} catch (error) {
		if (!isEnoent(error)) throw error;
		logger.warn("systemPromptTemplates template not found; using the bundled prompt", { model, path: templateFile });
	}
	return undefined;
}

/**
 * Join generated append blocks (memory, auto-learn, tool-command routes, MCP server
 * instructions) with the user's append prompt. Keep the user text in its own
 * section so it is not misclassified as MCP server-controlled instructions.
 */
export function composeAppendPrompt(appendParts: readonly string[], appendSystemPrompt?: string): string | undefined {
	if (!appendSystemPrompt?.trim()) return appendParts.join("\n\n") || undefined;
	if (!appendParts.length) return appendSystemPrompt;
	const document = prompt.doc(userAppendPromptTemplate, { userAppend: appendSystemPrompt });
	const generated = document.block("generated");
	for (const part of appendParts) generated.append(part);
	return document.render();
}

/** Build the system prompt with tools, guidelines, and context */
export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<BuildSystemPromptResult> {
	if ($env.NULL_PROMPT === "true") {
		return { systemPrompt: [], dynamicParts: [] };
	}

	const {
		customPrompt,
		systemPromptTemplate,
		resolvedSystemPromptTemplate: providedResolvedSystemPromptTemplate,
		resolvedCustomPrompt: providedResolvedCustomPrompt,
		tools,
		appendSystemPrompt,
		inlineToolDescriptors: providedInlineToolDescriptors,
		resolvedAppendSystemPrompt: providedResolvedAppendPrompt,
		appendSystemPromptParts = [],
		nativeTools = true,
		skillsSettings,
		toolNames: providedToolNames,
		cwd,
		additionalWorkspaceRoots = [],
		contextFiles: providedContextFiles,
		noContextFiles = false,
		excludeAgentsMd = false,
		skills: providedSkills,
		hiddenSkills,
		rules,
		alwaysApplyRules,
		intentField,
		intentGuidance,
		eagerTasks = false,
		eagerTasksAlways = false,
		taskBatch = true,
		taskIrcEnabled = false,
		secretsEnabled = false,
		resultShaping = "",
		workspaceTree: providedWorkspaceTree,
		scoutAvailable = true,
		delegationBias = "balanced",
		memoryBackend,
		securityEnabled = false,
		settingsApproval = false,
		crossInstanceAgents = false,
		agentMessaging = true,
		mcpUriAccess = true,
		evalPreludes = [],
		model,
		includeModelInPrompt = true,
		personality = "default",
		interactiveChrome = true,
		includeWorkspaceTree = false,
		renderMermaid = true,
		renderSvg = false,
		renderEmbeds = false,
		autoGraph = false,
		renderBlocks = false,
		textColors,
		reactions = false,
		mountedCommands = [],
		toolCommandDocs = "",
		autoQaEnabled = false,
		ovnfs,
		subagent = false,
		captureDynamicParts = false,
		activeRepoContext: providedActiveRepoContext,
		modelInstructions = [],
	} = options;
	const inlineToolDescriptors = providedInlineToolDescriptors ?? false;
	const resolvedCwd = cwd ?? getProjectDir();
	if (providedResolvedSystemPromptTemplate !== undefined && !providedResolvedSystemPromptTemplate.trim()) {
		throw new Error("system prompt template must not be empty");
	}
	const prepDefaults = {
		resolvedCustomPrompt: undefined as string | undefined,
		resolvedAppendPrompt: undefined as string | undefined,
		systemPromptCustomization: null as string | null,
		contextFiles: dedupeContainedContextFiles(
			excludeAgentsMd ? withoutAgentsMd(providedContextFiles ?? []) : (providedContextFiles ?? []),
		),
		skills: providedSkills ?? ([] as Skill[]),
		workspaceTree: {
			rootPath: resolvedCwd,
			rendered: "",
			truncated: false,
			totalLines: 0,
			agentsMdFiles: [],
		} satisfies WorkspaceTree,
		activeRepoContext: null as ActiveRepoContext | null,
		distroName: undefined as string | undefined,
		physicalCores: undefined as number | undefined,
	};

	const { promise: deadline, resolve: fireDeadline } = Promise.withResolvers<"__timeout__">();
	const deadlineTimer = setTimeout(() => fireDeadline("__timeout__"), SYSTEM_PROMPT_PREP_TIMEOUT_MS);
	// Unref so a fast prep does not hold a one-shot CLI alive waiting for this timer.
	deadlineTimer.unref();
	const timedOut: string[] = [];
	const failed: Array<{ name: string; error: unknown }> = [];

	async function withDeadline<T>(name: string, work: Promise<T>, fallback: T): Promise<T> {
		const tagged = work
			.then(value => ({ kind: "ok" as const, value }))
			.catch(error => ({ kind: "err" as const, error }));
		const result = await Promise.race([tagged, deadline]);
		if (result === "__timeout__") {
			timedOut.push(name);
			// Let the work continue in the background so its caches still warm; just log on completion.
			void tagged.then(r => {
				if (r.kind === "err") {
					logger.warn("Background system prompt preparation step failed", { name, error: String(r.error) });
				} else {
					logger.debug("Background system prompt preparation step completed after timeout", { name });
				}
			});
			return fallback;
		}
		if (result.kind === "err") {
			failed.push({ name, error: result.error });
			return fallback;
		}
		return result.value;
	}

	// Caller-owned raw content or templates control block 0. The secondary
	// capability-path SYSTEM.md walk-up must not augment either input.
	const callerControlsBlockZero =
		providedResolvedCustomPrompt !== undefined ||
		customPrompt !== undefined ||
		systemPromptTemplate !== undefined ||
		providedResolvedSystemPromptTemplate !== undefined;
	const systemPromptCustomizationPromise: Promise<string | null> = callerControlsBlockZero
		? Promise.resolve(null)
		: logger.time("loadSystemPromptFiles", loadSystemPromptFiles, { cwd: resolvedCwd });
	const contextFilesPromise = (async () => {
		const primary = providedContextFiles
			? providedContextFiles
			: await logger.time("loadProjectContextFiles", loadProjectContextFiles, { cwd: resolvedCwd });
		// Only the primary root owns user context, including a process-scoped --agents-file replacement.
		const additionalRoots = additionalWorkspaceRoots.filter(d => path.resolve(d) !== path.resolve(resolvedCwd));
		if (additionalRoots.length === 0 || noContextFiles) return excludeAgentsMd ? withoutAgentsMd(primary) : primary;
		const extra = await Promise.all(
			additionalRoots.map(root => loadProjectContextFiles({ cwd: root, projectOnly: true }).catch(() => [])),
		);
		// Excluded AGENTS content must not make an allowed context file look redundant.
		const merged = [...primary, ...extra.flat()];
		return dedupeContainedContextFiles(excludeAgentsMd ? withoutAgentsMd(merged) : merged);
	})();
	const additionalRootsForTree = additionalWorkspaceRoots.filter(d => path.resolve(d) !== path.resolve(resolvedCwd));
	const workspaceTreePromise = (async () => {
		const primary =
			providedWorkspaceTree !== undefined
				? await Promise.resolve(providedWorkspaceTree)
				: includeWorkspaceTree
					? await logger.time("buildWorkspaceTree", () =>
							buildWorkspaceTree(resolvedCwd, { timeoutMs: SYSTEM_PROMPT_PREP_TIMEOUT_MS }),
						)
					: { rootPath: resolvedCwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] };
		if (additionalRootsForTree.length === 0 || !includeWorkspaceTree) return primary;
		const extraTrees = await Promise.all(
			additionalRootsForTree.map(root =>
				buildWorkspaceTree(root, { timeoutMs: SYSTEM_PROMPT_PREP_TIMEOUT_MS }).catch(() => ({
					rootPath: root,
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				})),
			),
		);
		return { ...primary, agentsMdFiles: [...primary.agentsMdFiles, ...extraTrees.flatMap(t => t.agentsMdFiles)] };
	})();
	const skillsPromise: Promise<readonly Skill[]> =
		providedSkills !== undefined
			? Promise.resolve(providedSkills)
			: skillsSettings?.enabled !== false
				? loadSkills({ ...skillsSettings, cwd: resolvedCwd }).then(result => result.skills)
				: Promise.resolve([]);
	const activeRepoContextPromise =
		providedActiveRepoContext !== undefined
			? Promise.resolve(providedActiveRepoContext)
			: logger.time("resolveActiveRepoContext", () => resolveActiveRepoContext(resolvedCwd));
	// "none" (explicit off — and every subagent and print run) omits the block and skips the file lookup.
	const bundledPersonality = personality === "none" ? "" : PERSONALITY_SPECS[personality].trim();
	const personalityPromise: Promise<string> =
		personality === "none"
			? Promise.resolve("")
			: logger
					.time("loadPersonalityOverride", loadPersonalityOverride)
					.then(override => override ?? bundledPersonality);
	const distroNamePromise = logger.time("getDistroName", getDistroName);
	const physicalCoresPromise = logger.time("getPhysicalCoreCount", getPhysicalCoreCount);

	const [
		selectedSystemPromptTemplate,
		resolvedCustomPrompt,
		resolvedAppendPrompt,
		systemPromptCustomization,
		contextFiles,
		skills,
		workspaceTree,
		activeRepoContext,
		personalityBlock,
		distroName,
		physicalCores,
	] = await Promise.all([
		providedResolvedSystemPromptTemplate !== undefined
			? Promise.resolve(providedResolvedSystemPromptTemplate)
			: resolvePromptInput(systemPromptTemplate, "system prompt template", { strictTemplateFile: true }),
		withDeadline(
			"customPrompt",
			providedResolvedCustomPrompt !== undefined
				? Promise.resolve(providedResolvedCustomPrompt)
				: resolvePromptInput(customPrompt, "custom prompt"),
			prepDefaults.resolvedCustomPrompt,
		),
		withDeadline(
			"appendSystemPrompt",
			providedResolvedAppendPrompt !== undefined
				? Promise.resolve(providedResolvedAppendPrompt)
				: resolvePromptInput(appendSystemPrompt, "append system prompt", { expandAtImports: true }),
			prepDefaults.resolvedAppendPrompt,
		),
		withDeadline("loadSystemPromptFiles", systemPromptCustomizationPromise, prepDefaults.systemPromptCustomization),
		withDeadline("loadProjectContextFiles", contextFilesPromise, prepDefaults.contextFiles).then(
			dedupeContainedContextFiles,
		),
		withDeadline("loadSkills", skillsPromise, prepDefaults.skills),
		withDeadline("buildWorkspaceTree", workspaceTreePromise, prepDefaults.workspaceTree),
		withDeadline("resolveActiveRepoContext", activeRepoContextPromise, prepDefaults.activeRepoContext),
		withDeadline("loadPersonalityOverride", personalityPromise, bundledPersonality),
		withDeadline("getDistroName", distroNamePromise, prepDefaults.distroName),
		withDeadline("getPhysicalCoreCount", physicalCoresPromise, prepDefaults.physicalCores),
	]);
	clearTimeout(deadlineTimer);
	// `systemPromptTemplates` replaces only the bundled default, so every selected raw or template
	// source for block 0 wins over it.
	const resolvedSystemPromptTemplate =
		selectedSystemPromptTemplate ??
		(resolvedCustomPrompt === undefined
			? await loadModelSystemPromptTemplate(options.modelSystemPromptTemplates ?? [], model)
			: undefined);
	const agentsMdFiles = noContextFiles
		? []
		: Array.from(new Set(workspaceTree.agentsMdFiles)).sort().slice(0, AGENTS_MD_LIMIT);

	if (timedOut.length > 0) {
		logger.warn("System prompt preparation steps timed out; using minimal fallback for those steps", {
			cwd: resolvedCwd,
			timeoutMs: SYSTEM_PROMPT_PREP_TIMEOUT_MS,
			steps: timedOut,
		});
		// An interactive host writes nothing ahead of its UI (a Tern surface
		// would open over the line); the log above has it.
		if (!isInteractiveHost()) {
			process.stderr.write(
				`Warning: system prompt preparation steps timed out after ${SYSTEM_PROMPT_PREP_TIMEOUT_MS}ms (${timedOut.join(", ")}); using minimal fallback for those steps.\n`,
			);
		}
	}
	if (failed.length > 0) {
		for (const { name, error } of failed) {
			logger.warn("System prompt preparation step failed; using minimal fallback", {
				cwd: resolvedCwd,
				step: name,
				error: String(error),
			});
		}
	}

	const promptCwd = normalizePromptPath(resolvedCwd);

	// Build tool metadata for system prompt rendering.
	// Priority: explicit list > tools map > conservative SDK fallback.
	let toolNames = providedToolNames;
	if (!toolNames) {
		toolNames = tools ? Array.from(tools.keys()) : [...DEFAULT_SYSTEM_PROMPT_TOOL_NAMES];
	}

	// List mode shows a compact tool-name list; it only applies when descriptors
	// stay in provider-native tool schemas AND native tool calling is active.
	// Otherwise render the full functions-namespace catalog in the system prompt.
	const toolListMode = !inlineToolDescriptors && nativeTools;
	// Build tool descriptions for system prompt rendering.
	const toolPromptNames = new Map<string, string>(toolNames.map(name => [name, tools?.get(name)?.wireName ?? name]));
	// Mounted tool commands count as present for prompt gates ({% if "lsp" in tools %})
	// and are referred to by their bare name, which is also the command to run.
	// The Tool Inventory list stays limited to tools with a top-level definition.
	for (const mounted of mountedCommands) {
		if (!toolPromptNames.has(mounted.name)) toolPromptNames.set(mounted.name, mounted.name);
	}
	const toolRefs = Object.fromEntries(toolPromptNames.entries());
	const mountedCommandNames = new Set(mountedCommands.map(mounted => mounted.name));
	// A direct custom tool can share a name with a mounted tool command.
	// Presence in both toolNames and tools proves it still has a top-level definition.
	const inventoryToolNames =
		mountedCommandNames.size === 0
			? toolNames
			: toolNames.filter(name => tools?.has(name) || !mountedCommandNames.has(name));
	const toolInfo = inventoryToolNames.map(name => ({
		name: toolPromptNames.get(name) ?? name,
		internalName: name,
		label: tools?.get(name)?.label ?? "",
	}));
	const catalogTools = toolListMode
		? undefined
		: new Map<string, InbandTool>(
				inventoryToolNames.map(name => {
					const meta = tools?.get(name);
					return [
						name,
						{
							name: toolPromptNames.get(name) ?? name,
							description: meta?.description ?? "",
							parameters: meta?.parameters ?? ({ type: "object" } as TSchema),
							examples: meta?.examples,
						},
					];
				}),
			);
	const toolInventory = catalogTools ? renderToolInventory([...catalogTools.values()]) : "";

	// Filter skills for the rendered system prompt:
	// - require an active tool that declares `skill://` read capability (any tool
	//   name, not just `read`, so custom resolvers count once projected; mounted
	//   tool commands count too when their metadata is projected);
	// - drop skills with frontmatter `hide: true` or hidden by an extension (still loadable via
	//   skill:// and /skill:<name>).
	const hasSkillReader =
		tools === undefined
			? toolNames.includes("read")
			: toolNames.some(name => toolReadsSkillUris(tools.get(name))) ||
				mountedCommands.some(entry => toolReadsSkillUris(tools.get(entry.name)));
	const hasSkillUriAccess = hasSkillReader && skills.length > 0;
	const schemeHost: SchemeHost = {
		skillUriAccess: hasSkillUriAccess,
		ruleCount: rules?.length ?? 0,
		memoryBackend,
		securityEnabled,
		settingsApproval,
		crossInstanceAgents,
		subagent,
		agentMessaging,
		mcpUriAccess,
	};
	const filteredSkills = renderSkillDescriptions(
		hasSkillReader ? skills.filter(skill => isSkillListed(skill, hiddenSkills)) : [],
	);

	const usesCustomPrompt = resolvedCustomPrompt !== undefined;
	const effectiveSystemPromptCustomization = dedupePromptSource(systemPromptCustomization, [
		resolvedSystemPromptTemplate,
		resolvedCustomPrompt,
		resolvedAppendPrompt,
	]);
	const activeTemplate = resolvedSystemPromptTemplate ?? defaultSystemPromptTemplate;
	const contextPromptSources = contextFiles.map(file => file.content);
	const promptSources = [
		effectiveSystemPromptCustomization,
		resolvedSystemPromptTemplate,
		resolvedCustomPrompt,
		resolvedAppendPrompt,
		...contextPromptSources,
	];
	const injectedAlwaysApplyRules = dedupeAlwaysApplyRules(alwaysApplyRules, promptSources);

	// A fence a file leaves open is closed at its end, so it never leaves the rest of the prompt unformatted.
	const promptContextFiles = contextFiles.map(file => ({
		...file,
		content: prompt.format(prompt.closeCodeFence(file.content)),
	}));
	// Each `{% for %}` iteration over a context file or skill records where that source landed.
	const sourceItems = [...promptContextFiles, ...filteredSkills];
	const sourceIdentities: SourceIdentity[] = [
		...promptContextFiles.map((file, index) => ({
			id: `instruction-${index}`,
			kind: "instruction-files" as const,
			label: file.path,
		})),
		...filteredSkills.map((skill, index) => ({
			id: `skill-${index}`,
			kind: "skills" as const,
			label: skill.name,
			path: skill.filePath,
		})),
	];
	const environment = getEnvironmentInfo(distroName, physicalCores);
	const renderData: prompt.TemplateContext = {
		systemPromptCustomization: effectiveSystemPromptCustomization,
		customPrompt: resolvedCustomPrompt,
		appendPrompt: resolvedAppendPrompt ?? "",
		tools: [...new Set([...toolNames, ...mountedCommands.map(mounted => mounted.name)])],
		toolInfo,
		toolInventory,
		inlineToolDescriptors,
		toolListMode,
		toolRefs,
		environment,
		contextFiles: promptContextFiles,
		agentsMdSearch: { files: agentsMdFiles },
		workspaceTree,
		hasSkillUriAccess,
		internalUrls: InternalUrlRouter.instance().describe(schemeHost),
		internalUrlReference: InternalUrlRouter.instance().reference(),
		skills: filteredSkills,
		rules: rules ?? [],
		alwaysApplyRules: injectedAlwaysApplyRules,
		cwd: promptCwd,
		additionalWorkspaceRoots: additionalWorkspaceRoots.filter(d => path.resolve(d) !== path.resolve(resolvedCwd)),
		model: includeModelInPrompt ? (model ?? "") : "",
		// An explicit eager-tasks mode lifts balanced/restrained wording to eager; gated has its own eager-tasks text.
		delegationTier: eagerTasks && delegationBias !== "gated" ? "eager" : delegationBias,
		personality: personalityBlock,
		interactiveChrome,
		intentTracing: !!intentField,
		intentField: intentField ?? "",
		intentGuidance: $env.PI_INTENT_PROMPT || intentGuidance || "",
		eagerTasks,
		eagerTasksAlways,
		taskBatch,
		scoutAvailable,
		taskIrcEnabled,
		secretsEnabled,
		resultShaping,
		browserEnabled: evalPreludes.some(prelude => prelude.name === "browser"),
		computerEnabled: evalPreludes.some(prelude => prelude.name === "computer"),
		includeWorkspaceTree,
		renderMermaid,
		renderSvg,
		renderEmbeds,
		autoGraph,
		renderBlocks,
		textColors: textColors === true,
		reactions,
		mountedCommands,
		hasDynamicToolCommands: mountedCommands.some(mounted => mounted.dynamic === true),
		toolCommandDocs,
		autoQaEnabled,
		// The guidance pastes it into shell commands: always single-quoted, so no path character splits or expands it.
		ovnfs: ovnfs && quotePosixArgument(ovnfs),
		subagent,
	};
	const systemTemplate = usesCustomPrompt ? customSystemPromptTemplate : activeTemplate;
	const systemSource =
		resolvedSystemPromptTemplate === undefined
			? usesCustomPrompt
				? "custom-system-prompt.md"
				: "system-prompt.md"
			: "SYSTEM.template.md";
	let systemBlock: RenderedPromptBlock;
	// Instructions the rendered template has no anchor for join the project block's append slot.
	let unplacedInstructions: readonly ModelInstruction[] = [];
	try {
		const placement = placeModelInstructions(systemTemplate, modelInstructions);
		unplacedInstructions = placement.unplaced;
		systemBlock = renderInspectablePromptBlock(
			systemTemplate,
			renderData,
			systemSource,
			0,
			false,
			captureDynamicParts,
			usesCustomPrompt ? CUSTOM_PROMPT_PART_PROBES : SYSTEM_PROMPT_PART_PROBES,
			sourceItems,
			// Match upstream's missing-value policy for custom templates without weakening mandatory syntax failures.
			{ lenient: resolvedSystemPromptTemplate !== undefined },
			placement.anchored,
		);
	} catch (error) {
		if (resolvedSystemPromptTemplate === undefined) throw error;
		if (selectedSystemPromptTemplate === undefined) {
			logger.warn("Ignoring invalid systemPromptTemplates template; using the bundled prompt", {
				model,
				error: String(error),
			});
			const placement = placeModelInstructions(defaultSystemPromptTemplate, modelInstructions);
			unplacedInstructions = placement.unplaced;
			systemBlock = renderInspectablePromptBlock(
				defaultSystemPromptTemplate,
				renderData,
				"system-prompt.md",
				0,
				false,
				captureDynamicParts,
				SYSTEM_PROMPT_PART_PROBES,
				sourceItems,
				undefined,
				placement.anchored,
			);
		} else {
			// Selected templates are mandatory, so a stale helper must fail; naming the source keeps that failure actionable.
			// Resolution returns file content for paths and the input itself for inline SDK templates.
			const templateSource =
				systemPromptTemplate !== undefined && systemPromptTemplate !== selectedSystemPromptTemplate
					? shortenPath(systemPromptTemplate)
					: "inline template";
			throw new Error(
				`Could not render system prompt template ${templateSource}: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}
	const systemPrompt = [systemBlock.text];
	const sources = trackedSources(systemBlock, 0, sourceIdentities);
	const dynamicParts: DynamicPromptPart[] = [...systemBlock.dynamicParts];
	for (const prelude of evalPreludes) {
		const guidance = prelude.guidance?.trim();
		if (guidance) systemPrompt.push(guidance);
	}
	// Keep cwd-specific content in trailing project blocks for cache affinity.
	// Raw overrides remain literal while context and append instructions follow
	// the base block instead of displacing its stable provider-cache prefix.
	// Project rules stay stable per working directory; the workspace block changes
	// within it (mtime-ordered tree, roots, repo state), so it trails as its own
	// block and providers can anchor a cache breakpoint between the two.
	const projectRenderData = {
		...renderData,
		activeRepoContext: activeRepoContext
			? prompt.render(activeRepoContextTemplate, {
					relativeRepoRoot: normalizePromptPath(activeRepoContext.relativeRepoRoot),
				})
			: "",
	};
	const projectBlockIndex = systemPrompt.length;
	const projectBlock = renderInspectablePromptBlock(
		projectPromptTemplate,
		projectRenderData,
		"project-prompt.md",
		projectBlockIndex,
		true,
		captureDynamicParts,
		PROJECT_PROMPT_PART_PROBES,
		sourceItems,
		undefined,
		unplacedInstructions,
	);
	if (projectBlock.text) {
		sources.push(...trackedSources(projectBlock, projectBlockIndex, sourceIdentities));
		systemPrompt.push(projectBlock.text);
		dynamicParts.push(...projectBlock.dynamicParts);
	}
	const workspaceBlock = renderInspectablePromptBlock(
		workspacePromptTemplate,
		projectRenderData,
		"workspace-prompt.md",
		systemPrompt.length,
		true,
		captureDynamicParts,
		WORKSPACE_PROMPT_PART_PROBES,
	);
	if (workspaceBlock.text) {
		systemPrompt.push(workspaceBlock.text);
		dynamicParts.push(...workspaceBlock.dynamicParts);
	}
	if (captureDynamicParts && appendSystemPromptParts.length > 0) {
		const appendContainer = dynamicParts.find(part => part.id === "append-prompt");
		if (!appendContainer) {
			throw new Error("Append system prompt parts were provided, but no append prompt was rendered");
		}
		const renderedBlock = systemPrompt[appendContainer.providerBlockIndex];
		if (renderedBlock === undefined) {
			throw new Error(`Append prompt references missing provider block ${appendContainer.providerBlockIndex}`);
		}
		for (const part of appendSystemPromptParts) {
			addDynamicPart(
				dynamicParts,
				{ ...part, providerBlockIndex: appendContainer.providerBlockIndex },
				part.text,
				renderedBlock,
			);
		}
	}

	// Claim delivery only when the rendered block 0 actually carries the tool-command
	// catalog, so a template that references {{toolCommandDocs}} keeps mount-notice
	// dedupe while one that omits it stays honest.
	const toolCommandCatalogNames =
		!resolvedCustomPrompt && toolCommandDocs.length > 0 && systemBlock.text.includes(toolCommandDocs)
			? mountedCommands.map(mounted => mounted.name)
			: undefined;
	const toolCatalog =
		catalogTools && !resolvedCustomPrompt && toolInventory.length > 0 && systemBlock.text.includes(toolInventory)
			? { text: toolInventory, tools: catalogTools }
			: undefined;
	return {
		systemPrompt,
		dynamicParts,
		toolCommandCatalogNames,
		toolCatalog,
		sources: { blocks: systemPrompt.slice(), sources },
	};
}
