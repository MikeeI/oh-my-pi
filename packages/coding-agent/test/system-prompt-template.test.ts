import { describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgSystemPromptTemplates } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { compileModelPatterns } from "@oh-my-pi/pi-coding-agent/utils/model-patterns";
import { createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import {
	compileModelInstructions,
	parseModelInstructionFile,
	resolveModelInstructions,
} from "@oh-my-pi/pi-coding-agent/session/model-instructions";
import { __resetDirsFromEnvForTests, CONFIG_DIR_NAME, getAgentDir, logger, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreEnvValue, restoreSettingsTestState } from "./helpers/settings-test-state";

const LITERAL = "literal prompt text";
const MALFORMED = "{% if eagerTasks %}";

interface DiscoveryPaths {
	cwd: string;
	projectConfig: string;
	userConfig: string;
}

/** Runs `fn` with HOME, the user config dir, and a project dir isolated under a temp root. */
async function withDiscoveryHome<T>(fn: (paths: DiscoveryPaths) => Promise<T>): Promise<T> {
	using tempDir = TempDir.createSync("omp-system-prompt-template-discovery-");
	const home = tempDir.join("home");
	const homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
	const previous = {
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		PI: process.env.PI_CODING_AGENT_DIR,
	};
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	restoreEnvValue("PI_CODING_AGENT_DIR", undefined);
	__resetDirsFromEnvForTests();
	try {
		const cwd = tempDir.join("project");
		return await fn({ cwd, projectConfig: path.join(cwd, CONFIG_DIR_NAME), userConfig: getAgentDir() });
	} finally {
		homedirSpy.mockRestore();
		restoreEnvValue("HOME", previous.HOME);
		restoreEnvValue("USERPROFILE", previous.USERPROFILE);
		restoreEnvValue("PI_CODING_AGENT_DIR", previous.PI);
		__resetDirsFromEnvForTests();
	}
}

/** Builds the prompt for `cwd` with empty context and returns its joined text. */
async function render(cwd: string, overrides: Partial<BuildSystemPromptOptions> = {}) {
	const result = await buildSystemPrompt({
		cwd,
		contextFiles: [],
		skills: [],
		rules: [],
		toolNames: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		...overrides,
	});
	return { ...result, text: result.systemPrompt.join("\n\n") };
}

describe("per-model system prompt template", () => {
	const compile = (templates: Record<string, string>) => compileModelPatterns(templates, (file: string) => file);

	it("selects the longest matching key regardless of config order", async () => {
		using dir = TempDir.createSync("omp-model-prompt-");
		const routerPath = dir.join("router.md");
		const qwenPath = dir.join("qwen.md");
		await Bun.write(routerPath, "ROUTER TEMPLATE {{ model }}");
		await Bun.write(qwenPath, "QWEN TEMPLATE {{ model }}");
		// The shorter key comes first, so first-match would select the wrong file.
		const templates = compile({ qwen: qwenPath, "openrouter/qwen": routerPath });
		const result = await render(dir.path(), {
			model: "openrouter/qwen/qwen3",
			modelSystemPromptTemplates: templates,
		});
		expect(result.systemPrompt[0]).toBe("ROUTER TEMPLATE openrouter/qwen/qwen3");
	});

	it("does not read the per-model template when an explicit template applies", async () => {
		using dir = TempDir.createSync("omp-model-prompt-");
		// Success proves EISDIR was not swallowed or mistaken for a missing template.
		const result = await render(dir.path(), {
			systemPromptTemplate: "PROJECT TEMPLATE",
			model: "anthropic/claude-test",
			modelSystemPromptTemplates: compile({ claude: dir.path() }),
		});
		expect(result.text).toContain("PROJECT TEMPLATE");
	});

	it.each([
		{
			name: "missing",
			content: undefined,
			warning: "systemPromptTemplates template not found; using the bundled prompt",
		},
		{
			name: "empty",
			content: " \n",
			warning: "Ignoring empty systemPromptTemplates template; using the bundled prompt",
		},
		{
			name: "malformed",
			content: MALFORMED,
			warning: "Ignoring invalid systemPromptTemplates template; using the bundled prompt",
		},
	])("warns when the selected template is $name", async ({ content, warning }) => {
		using dir = TempDir.createSync("omp-model-prompt-");
		const templatePath = dir.join("templates", "claude.md");
		if (content !== undefined) await Bun.write(templatePath, content);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			await render(dir.path(), {
				model: "anthropic/claude-test",
				modelSystemPromptTemplates: compile({ claude: templatePath }),
			});
			expect(warn.mock.calls.filter(([message]) => message === warning)).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("per-model instructions", () => {
	it("places each instruction at its anchor, and at the append slot when the prompt lacks the anchor", async () => {
		await withDiscoveryHome(async ({ cwd }) => {
			const modelInstructions = [
				{ at: "general", text: "GENERAL NOTE" },
				{ at: "critical", text: "CRITICAL NOTE" },
				{ at: "append", text: "APPEND NOTE" },
			];
			const bundled = await render(cwd, { appendSystemPrompt: "USER APPEND", modelInstructions });
			const general = bundled.text.indexOf("GENERAL NOTE");
			expect(bundled.text.lastIndexOf("- **Single-pass edits.**", general)).toBeGreaterThan(-1);
			expect(bundled.text.indexOf("# Tool I/O")).toBeGreaterThan(general);
			expect(bundled.text).toContain("CRITICAL NOTE\n</critical>");
			expect(bundled.text.indexOf("APPEND NOTE")).toBeGreaterThan(bundled.text.indexOf("USER APPEND"));
			// Block 0 is shared across directories: only the project block may carry append-slot text.
			expect(bundled.systemPrompt[0]).not.toContain("APPEND NOTE");

			const custom = await render(cwd, { customPrompt: LITERAL, modelInstructions });
			expect(custom.systemPrompt[0]).not.toContain("GENERAL NOTE");
			const tail = custom.systemPrompt.at(-1) ?? "";
			expect(tail.indexOf("CRITICAL NOTE")).toBeGreaterThan(tail.indexOf("GENERAL NOTE"));
			expect(tail.indexOf("APPEND NOTE")).toBeGreaterThan(tail.indexOf("CRITICAL NOTE"));
		});
	});

	it("selects files by glob across routed ids, honors exclude, and orders user files before project files", () => {
		const file = (name: string, level: "user" | "project", models: string[], exclude: string[] = []) => ({
			name,
			path: `/${level}/${name}.md`,
			models,
			exclude,
			at: "append",
			text: name,
			_source: createSourceMeta("native", `/${level}/${name}.md`, level),
		});
		const compiled = compileModelInstructions([
			file("a-router", "project", ["openrouter/*"]),
			file("flash", "user", ["**/deepseek-*-flash"]),
			file("qwen", "user", ["qwen/*", "openrouter/qwen/*"], ["**/*coder*"]),
		]);
		const texts = (provider: string, id: string) =>
			resolveModelInstructions(compiled, { provider, id }).map(instruction => instruction.text);
		expect(texts("deepseek", "deepseek-v4.1-flash")).toEqual(["flash"]);
		expect(texts("openrouter", "deepseek/deepseek-v4.1-flash")).toEqual(["flash", "a-router"]);
		expect(texts("openrouter", "qwen/qwen3-max")).toEqual(["qwen", "a-router"]);
		expect(texts("openrouter", "qwen/qwen3-coder")).toEqual(["a-router"]);
		expect(texts("deepseek", "deepseek-v4.1-pro")).toEqual([]);
	});

	it("parses a file's selection and placement, and names every problem of an invalid one", () => {
		expect(
			parseModelInstructionFile(
				'---\nmodels: ["**/deepseek-*"]\nexclude: "**/*pro*"\nat: general\n---\nbatch\n',
				"/ok.md",
			),
		).toEqual({ models: ["**/deepseek-*"], exclude: ["**/*pro*"], at: "general", text: "batch" });
		expect(parseModelInstructionFile('---\nmodels: "*"\n---\nbody', "/default.md").at).toBe("append");

		let message = "";
		try {
			parseModelInstructionFile('---\nmodels: " qwen/*"\nmodel: typo\nat: nowhere\n---\n', "/bad.md");
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("/bad.md");
		expect(message).toContain('unknown key "model"');
		expect(message).toContain("models must be a glob or a non-empty list of globs, without surrounding spaces");
		expect(message).toContain("at must be one of engineering,");
		expect(message).toContain("body must not be empty");
	});
});

describe("systemPromptTemplates config validation", () => {
	async function loadConfig(systemPromptTemplates: Record<string, unknown>): Promise<Settings> {
		using tempDir = TempDir.createSync("omp-system-prompt-templates-config-");
		const agentDir = tempDir.join("agent");
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ systemPromptTemplates }));
		const state = beginSettingsTest();
		try {
			return await Settings.init({ cwd: tempDir.join("project"), agentDir });
		} finally {
			AgentStorage.close();
			restoreSettingsTestState(state);
		}
	}

	it("rejects a config.yml naming blank keys and non-absolute paths, and accepts valid entries", async () => {
		const valid = { claude: "~/x.md", "openrouter/gpt": "/tmp/x.md" };
		const loading = loadConfig({ "": "/tmp/blank.md", glm: "prompts/x.md", qwen: null, ...valid });
		await expect(loading).rejects.toThrow(
			'model patterns must not be blank (use SYSTEM.md or APPEND_SYSTEM.md for every model): ""',
		);
		const message = await loading.catch((error: Error) => error.message);
		expect(message).toContain("template paths must be absolute or start with ~/: glm, qwen");
		expect(message).not.toContain("claude");
		expect(message).not.toContain("openrouter/gpt");

		expect(cfgSystemPromptTemplates.get(await loadConfig(valid))).toEqual(valid);
	});
});
