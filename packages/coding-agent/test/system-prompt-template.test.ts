import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgSystemPromptTemplates } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { compileModelPatterns } from "@oh-my-pi/pi-coding-agent/utils/model-patterns";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

const MALFORMED = "{% if eagerTasks %}";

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
		using dir = TempDir.createSync("@omp-model-prompt-");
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
		using dir = TempDir.createSync("@omp-model-prompt-");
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
		using dir = TempDir.createSync("@omp-model-prompt-");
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

describe("systemPromptTemplates config validation", () => {
	async function loadConfig(systemPromptTemplates: Record<string, unknown>): Promise<Settings> {
		using tempDir = TempDir.createSync("@omp-system-prompt-templates-config-");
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
