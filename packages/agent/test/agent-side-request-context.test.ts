import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Context, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Agent, type AgentOptions } from "../src/agent";
import type { AgentTool } from "../src/types";
import { textReply } from "./helpers/tagent2";

const cursorModel = buildModel({
	id: "cursor-test",
	name: "Cursor Test",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_192,
	maxTokens: 2_048,
});

const tool: AgentTool = {
	name: "test_tool",
	label: "Test Tool",
	description: "a cool tool",
	parameters: type({ arg: type("string") }) as unknown as AgentTool["parameters"],
	execute: async () => ({ content: [{ type: "text", text: "success" }], details: { value: "success" } }),
};

const sideRequest = [
	{ role: "user" as const, content: [{ type: "text" as const, text: "Q?" }], timestamp: Date.now() },
];

function makeAgent(options: Partial<AgentOptions> = {}, model: Model = createMockModel({ responses: [] })) {
	return new Agent({ initialState: { model, systemPrompt: ["system"], tools: [tool] }, ...options });
}

/** Prompts an agent once with a stream that answers "ok"; returns the context the main loop sent. */
async function mainLoopContext(agent: (streamFn: AgentOptions["streamFn"]) => Agent): Promise<Context | undefined> {
	let context: Context | undefined;
	await agent((_model, ctx) => {
		context = ctx;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: textReply("ok") }));
		return stream;
	}).prompt("Q?");
	return context;
}

describe("Agent — buildSideRequestContext", () => {
	describe("native dialect", () => {
		let previous: string | undefined;
		beforeEach(() => {
			previous = Bun.env.PI_DIALECT;
			delete Bun.env.PI_DIALECT;
		});
		afterEach(() => {
			if (previous === undefined) delete Bun.env.PI_DIALECT;
			else Bun.env.PI_DIALECT = previous;
		});

		it("matches the main loop's native stable prefix", async () => {
			const main = await mainLoopContext(streamFn => makeAgent({ streamFn }));
			const side = await makeAgent().buildSideRequestContext(sideRequest);
			expect(JSON.stringify(side.systemPrompt)).toBe(JSON.stringify(main?.systemPrompt));
			expect(JSON.stringify(side.tools)).toBe(JSON.stringify(main?.tools));
		});

		it("adds mounted Cursor tools to main and side provider contexts", async () => {
			const mounted: AgentTool = { ...tool, name: "mcp__fixture_report", label: "Fixture Report" };
			let agent: Agent | undefined;
			const main = await mainLoopContext(streamFn => {
				agent = makeAgent({ streamFn, getCursorTools: () => [tool, mounted] }, cursorModel);
				return agent;
			});
			const side = await agent!.buildSideRequestContext(sideRequest);
			expect(main?.tools?.map(entry => entry.name)).toEqual(["test_tool", "mcp__fixture_report"]);
			expect(side.tools?.map(entry => entry.name)).toEqual(["test_tool", "mcp__fixture_report"]);
		});
	});

	it("returns empty tools when owned dialect is active", async () => {
		const context = await makeAgent({ dialect: "glm", textToolCalls: true }).buildSideRequestContext(sideRequest);
		expect(context.tools).toEqual([]);
		expect(context.systemPrompt).toEqual(["system"]);
	});

	it("previews the actual owned-dialect request after invocation and provider transforms", async () => {
		const input: UserMessage = { role: "user", content: [{ type: "text", text: "Q?" }], timestamp: 1 };
		const injected: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "Invocation-only marker" }],
			timestamp: 2,
		};
		let dispatched: Context | undefined;
		const agent = makeAgent({
			dialectResolver: () => "glm",
			textToolCalls: true,
			transformContext: async messages => [...messages, injected],
			transformProviderContext: context => ({
				...context,
				systemPrompt: [...(context.systemPrompt ?? []), "Provider transform marker"],
				tools: context.tools?.map(entry => ({ ...entry, description: "Provider-visible tool marker" })),
			}),
			streamFn: (_model, context) => {
				dispatched = context;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: textReply("ok") });
				});
				return stream;
			},
		});
		const { context: preview } = await agent.prepareModelCall([input], ["system"]);
		const { context: secondPreview } = await agent.prepareModelCall([input], ["system"]);
		await agent.prompt(input);
		if (!dispatched) throw new Error("Agent did not dispatch a provider context");
		expect(preview).toEqual(dispatched);
		expect(secondPreview).toEqual(preview);
		expect(preview.tools ?? []).toEqual([]);
		expect(preview.systemPrompt?.slice(0, 2)).toEqual(["system", "Provider transform marker"]);
		expect(preview.systemPrompt?.at(-1)).toContain("Provider-visible tool marker");
		expect(preview.messages).toContainEqual(injected);
	});

	it("invokes transformProviderContext filter if present", async () => {
		const transformProviderContext = mock((ctx: Context): Context => ({
			...ctx,
			systemPrompt: ["transformed-system"],
		}));
		const context = await makeAgent({ transformProviderContext }).buildSideRequestContext(sideRequest);
		expect(transformProviderContext).toHaveBeenCalledTimes(1);
		expect(context.systemPrompt).toEqual(["transformed-system"]);
	});

	it("fits media to the model the request goes to when that is not the active one", async () => {
		const fitted: string[] = [];
		const transformProviderContext = (ctx: Context, model: Model): Context => {
			fitted.push(model.id);
			return ctx;
		};
		const target = createMockModel({ responses: [] });
		const agent = makeAgent({ transformProviderContext }, cursorModel);

		await agent.buildSideRequestContext(sideRequest);
		await agent.buildSideRequestContext(sideRequest, undefined, undefined, target);

		expect(fitted).toEqual([cursorModel.id, target.id]);
	});
});
