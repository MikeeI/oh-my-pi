import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { BuildSystemPromptResult } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	createSubagentSystemPromptTransform,
	resolveSubagentSystemPrompt,
	type SubagentIrcRoster,
} from "@oh-my-pi/pi-coding-agent/task/subagent-system-prompt";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

function model(): Model<Api> {
	return buildModel({
		provider: "test",
		id: "test-model",
		name: "test-model",
		api: "openai-completions",
		baseUrl: "https://test.example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

function createYieldingSession(): AgentSession {
	const listeners: Array<(event: { type: string; [key: string]: unknown }) => void> = [];
	const session = {
		...createSessionDefaults(),
		agent: { state: { systemPrompt: ["test"] } },
		state: { messages: [] },
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["yield"],
		getEnabledToolNames: () => ["yield"],
		getMountedToolCommandNames: () => [],
		setActiveToolsByName: async () => {},
		setIrcWakeTurnObserver: () => {},
		holdIrcWakes: () => () => {},
		subscribeRunState: () => () => {},
		subscribe: (listener: (event: { type: string; [key: string]: unknown }) => void) => {
			listeners.push(listener);
			return () => {};
		},
		prompt: async () => {
			for (const listener of listeners) {
				listener({
					type: "tool_execution_end",
					toolCallId: "tool-yield",
					toolName: "yield",
					result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success" } },
					isError: false,
				});
			}
		},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => undefined,
		prepareForHeadlessAdvisorDrain: () => {},
		isAdvisorActive: () => false,
		waitForAdvisorCatchup: async () => {},
		addDisposer: () => {},
		abort: async () => {},
		dispose: async () => {},
	};
	return session as unknown as AgentSession;
}

async function withTemplateEnvironment(
	run: (paths: {
		projectDir: string;
		projectTemplate: string;
		userTemplate: string;
		projectBaseTemplate: string;
		userBaseTemplate: string;
	}) => Promise<void>,
): Promise<void> {
	const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-subagent-template-"));
	const projectDir = path.join(fixtureDir, "project");
	const testHome = path.join(fixtureDir, "home");
	const configDirName = `.omp-test-${path.basename(fixtureDir)}`;
	const originalConfigDir = process.env.PI_CONFIG_DIR;
	await fs.mkdir(projectDir, { recursive: true });
	await fs.mkdir(testHome, { recursive: true });
	const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(testHome);
	try {
		process.env.PI_CONFIG_DIR = configDirName;
		// User discovery reads the cached `getAgentDir()`; refresh it for the mocked home and config dir.
		__resetDirsFromEnvForTests();
		const userConfigDir = path.join(testHome, configDirName, "agent");
		await run({
			projectDir,
			projectTemplate: path.join(projectDir, ".omp", "SUBAGENT-SYSTEM.template.md"),
			userTemplate: path.join(userConfigDir, "SUBAGENT-SYSTEM.template.md"),
			projectBaseTemplate: path.join(projectDir, ".omp", "SYSTEM.template.md"),
			userBaseTemplate: path.join(userConfigDir, "SYSTEM.template.md"),
		});
	} finally {
		homedirSpy.mockRestore();
		if (originalConfigDir === undefined) {
			delete process.env.PI_CONFIG_DIR;
		} else {
			process.env.PI_CONFIG_DIR = originalConfigDir;
		}
		__resetDirsFromEnvForTests();
		await fs.rm(fixtureDir, { recursive: true, force: true });
	}
}

async function executeAndCaptureSystemPrompt(
	cwd: string,
): Promise<{ promptResult: BuildSystemPromptResult; systemPromptTemplate: string | undefined }> {
	let capturedPromptResult: BuildSystemPromptResult | undefined;
	let capturedSystemPromptTemplate: string | undefined;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		if (!options) throw new Error("Expected createAgentSession options");
		if (!options.systemPromptTransform) throw new Error("Expected a child system prompt transform");
		capturedPromptResult = options.systemPromptTransform({
			systemPrompt: ["base-block", "project-block"],
			dynamicParts: [
				{
					id: "base-part",
					source: "system-prompt.md",
					providerBlockIndex: 0,
					text: "base-block",
				},
				{
					id: "project-part",
					source: "project-prompt.md",
					providerBlockIndex: 1,
					text: "project-block",
				},
			],
			toolCommandCatalogNames: ["fixture-device"],
		});
		capturedSystemPromptTemplate = options.systemPromptTemplate;
		return { session: createYieldingSession(), extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	const testModel = model();
	const agent: AgentDefinition = {
		name: "scout",
		description: "test",
		systemPrompt: "Rendered scout role",
		source: "bundled",
	};
	const result = await runSubprocess({
		cwd,
		agent,
		task: "work",
		index: 0,
		id: "subagent-template-test",
		modelOverride: "test/test-model",
		settings: Settings.isolated(),
		modelRegistry: {
			refresh: async () => {},
			getAvailable: () => [testModel],
			getApiKey: async () => "test-key",
		} as never,
		enableLsp: false,
	});
	if (result.error) throw new Error(result.error);
	if (!capturedPromptResult) throw new Error("Expected the child system prompt to be captured");
	return { promptResult: capturedPromptResult, systemPromptTemplate: capturedSystemPromptTemplate };
}

describe("subagent system prompt templates", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.serial("appends the bundled wrapper after the provider project block", async () => {
		await withTemplateEnvironment(async ({ projectDir }) => {
			const { promptResult, systemPromptTemplate } = await executeAndCaptureSystemPrompt(projectDir);
			expect(promptResult.systemPrompt[0]).toBe("base-block");
			expect(promptResult.systemPrompt[1]).toBe("project-block");
			expect(promptResult.systemPrompt[2]).toContain("⁂ Coop");
			expect(promptResult.systemPrompt[2]).toContain("Rendered scout role");
			expect(promptResult.dynamicParts.map(part => part.id)).toEqual([
				"base-part",
				"project-part",
				"subagent-wrapper",
			]);
			expect(promptResult.dynamicParts[1]?.providerBlockIndex).toBe(1);
			expect(promptResult.dynamicParts[2]).toMatchObject({
				source: "subagent-system-prompt.md",
				providerBlockIndex: 2,
			});
			expect(
				promptResult.dynamicParts.every(part =>
					promptResult.systemPrompt[part.providerBlockIndex]?.includes(part.text),
				),
			).toBe(true);
			expect(promptResult.toolCommandCatalogNames).toEqual(["fixture-device"]);
			expect(systemPromptTemplate).toBeUndefined();
		});
	});
	test.serial("reads the current IRC roster when the prompt transform runs", async () => {
		await withTemplateEnvironment(async ({ projectDir }) => {
			let roster: SubagentIrcRoster = {
				peers: [{ id: "early", displayName: "Early", kind: "task", status: "running" }],
				parkedCount: 0,
				omittedCount: 0,
			};
			const resolved = await resolveSubagentSystemPrompt(projectDir);
			const transform = createSubagentSystemPromptTransform(resolved, {
				agent: "Rendered scout role",
				structured: true,
				ircSelfId: "Child",
				ircRoster: () => roster,
			});
			roster = {
				peers: [{ id: "late", displayName: "Late", kind: "task", status: "idle" }],
				parkedCount: 2,
				omittedCount: 1,
			};

			const result = transform({
				systemPrompt: ["base-block", "project-block"],
				dynamicParts: [],
				toolCommandCatalogNames: [],
			});

			expect(result.systemPrompt[2]).toContain("`late` — Late (task, idle)");
			expect(result.systemPrompt[2]).toContain("1 more live peer(s) omitted.");
			expect(result.systemPrompt[2]).toContain("2 parked peer(s) omitted.");
			expect(result.systemPrompt[2]).not.toContain("`early`");
		});
	});

	// The fork transform owns the Child render inputs; an upstream input it does not forward vanishes silently.
	test.serial("renders the pending-jobs handoff guidance the run applies", async () => {
		await withTemplateEnvironment(async ({ projectDir }) => {
			const transform = createSubagentSystemPromptTransform(await resolveSubagentSystemPrompt(projectDir), {
				agent: "Rendered scout role",
				structured: true,
				pendingJobs: "handoff",
			});

			const result = transform({ systemPrompt: ["base-block"], dynamicParts: [], toolCommandCatalogNames: [] });

			expect(result.systemPrompt[1]).toContain("pass to your parent with your result");
		});
	});

	test.serial("names the selected wrapper when it references a legacy helper", async () => {
		await withTemplateEnvironment(async ({ projectDir, projectTemplate }) => {
			await fs.mkdir(path.dirname(projectTemplate), { recursive: true });
			await fs.writeFile(projectTemplate, '{{SECTION_SEPARATOR "Role"}} {{agent}}');
			const transform = createSubagentSystemPromptTransform(await resolveSubagentSystemPrompt(projectDir), {
				agent: "Rendered scout role",
				structured: true,
			});

			expect(() =>
				transform({ systemPrompt: ["base-block"], dynamicParts: [], toolCommandCatalogNames: [] }),
			).toThrow(`Could not render subagent system prompt template ${projectTemplate}:`);
		});
	});

	test.serial("renders a user template", async () => {
		await withTemplateEnvironment(async ({ projectDir, userTemplate, userBaseTemplate }) => {
			await fs.mkdir(path.dirname(userTemplate), { recursive: true });
			await fs.writeFile(userTemplate, "USER-SUBAGENT-MARKER {{agent}}");
			await fs.writeFile(userBaseTemplate, "USER-BASE-MARKER {{cwd}}");
			const { promptResult, systemPromptTemplate } = await executeAndCaptureSystemPrompt(projectDir);
			expect(promptResult.systemPrompt).toEqual([
				"base-block",
				"project-block",
				"USER-SUBAGENT-MARKER Rendered scout role",
			]);
			expect(promptResult.dynamicParts[2]?.source).toBe("SUBAGENT-SYSTEM.template.md");
			expect(systemPromptTemplate).toBe(userBaseTemplate);
		});
	});

	test.serial("prefers a project template over the user template", async () => {
		await withTemplateEnvironment(
			async ({ projectDir, projectTemplate, userTemplate, projectBaseTemplate, userBaseTemplate }) => {
				await fs.mkdir(path.dirname(projectTemplate), { recursive: true });
				await fs.mkdir(path.dirname(userTemplate), { recursive: true });
				await fs.writeFile(userTemplate, "USER-SUBAGENT-MARKER {{agent}}");
				await fs.writeFile(projectTemplate, "PROJECT-SUBAGENT-MARKER {{agent}}");
				await fs.writeFile(userBaseTemplate, "USER-BASE-MARKER {{cwd}}");
				await fs.writeFile(projectBaseTemplate, "PROJECT-BASE-MARKER {{cwd}}");
				const { promptResult, systemPromptTemplate } = await executeAndCaptureSystemPrompt(projectDir);
				expect(promptResult.systemPrompt).toEqual([
					"base-block",
					"project-block",
					"PROJECT-SUBAGENT-MARKER Rendered scout role",
				]);
				expect(promptResult.dynamicParts[2]?.source).toBe("SUBAGENT-SYSTEM.template.md");
				expect(systemPromptTemplate).toBe(projectBaseTemplate);
			},
		);
	});

	test.serial("rejects an empty selected template before dispatch", async () => {
		await withTemplateEnvironment(async ({ projectDir, projectTemplate }) => {
			await fs.mkdir(path.dirname(projectTemplate), { recursive: true });
			await fs.writeFile(projectTemplate, "\uFEFF  \n");
			await expect(executeAndCaptureSystemPrompt(projectDir)).rejects.toThrow(
				`Subagent system prompt template is empty: ${projectTemplate}`,
			);
		});
	});

	test.serial("rejects malformed Jinja before dispatch", async () => {
		await withTemplateEnvironment(async ({ projectDir, projectTemplate }) => {
			await fs.mkdir(path.dirname(projectTemplate), { recursive: true });
			await fs.writeFile(projectTemplate, "{% if agent %}");
			await expect(executeAndCaptureSystemPrompt(projectDir)).rejects.toBeInstanceOf(Error);
		});
	});
});
