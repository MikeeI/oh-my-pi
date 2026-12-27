import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const VIBE_MARKER = { extraBody: { metadata: { call_source: "vibe_code" } } };

/** A reasoning model whose thinking view holds a second copy of the operator marker. */
const model = buildModel({
	id: "budget-test",
	name: "Budget test",
	api: "openai-completions",
	provider: "mistral",
	baseUrl: "https://api.mistral.ai/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 1_000,
	compat: { ...VIBE_MARKER, whenThinking: VIBE_MARKER },
});

function budget(usagePercentage: number, initialBudget = 25.5) {
	return { usage_percentage: usagePercentage, initial_budget: initialBudget };
}

const COMPLETION_SSE = [
	{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
	{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
]
	.map(chunk => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...chunk })}\n\n`)
	.concat("data: [DONE]\n\n")
	.join("");

/** Sends one completion and reports which budget each upstream attempt was billed to. */
async function billedRoutes(account: string, budgets: unknown, refused: readonly string[] = []) {
	const routes: string[] = [];
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).endsWith("/billing/budget")) {
			return budgets === undefined ? new Response("", { status: 503 }) : Response.json(budgets);
		}
		const body: { metadata?: { call_source?: string } } = JSON.parse(String(init?.body));
		const route = body.metadata === undefined ? "api" : String(body.metadata.call_source);
		routes.push(route);
		if (refused.includes(route)) {
			return Response.json({ message: "budget used up", type: "billing_budget_exhausted" }, { status: 402 });
		}
		return new Response(COMPLETION_SSE, { headers: { "content-type": "text/event-stream" } });
	}) as FetchImpl;
	const message = await streamOpenAICompletions(
		model,
		{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
		{ apiKey: account, fetch, reasoning: "high" },
	).result();
	return { routes, stopReason: message.stopReason, status: message.errorStatus };
}

describe("mistral budget route", () => {
	it("spends the API budget first, then Vibe, then the API again", async () => {
		const order = [
			await billedRoutes("both-left", { api_budget: budget(30), vibe_budget: budget(10) }),
			await billedRoutes("api-spent", { api_budget: budget(100), vibe_budget: budget(10) }),
			await billedRoutes("no-api-plan", { api_budget: budget(0, 0), vibe_budget: budget(10) }),
			await billedRoutes("both-spent", { api_budget: budget(100), vibe_budget: budget(100) }),
			await billedRoutes("budget-unknown", undefined),
		];
		expect(order.map(result => result.routes)).toEqual([
			["api"],
			["vibe_code"],
			["vibe_code"],
			["api"],
			["vibe_code"],
		]);
		expect(order.every(result => result.stopReason === "stop")).toBe(true);
	});

	it("switches budgets once on a 402 and keeps the working one", async () => {
		const budgets = { api_budget: budget(99.9), vibe_budget: budget(10) };
		expect(await billedRoutes("stale", budgets, ["api"])).toMatchObject({
			routes: ["api", "vibe_code"],
			stopReason: "stop",
		});
		expect((await billedRoutes("stale", budgets, ["api"])).routes).toEqual(["vibe_code"]);
		expect(await billedRoutes("both-refuse", budgets, ["api", "vibe_code"])).toMatchObject({
			routes: ["api", "vibe_code"],
			stopReason: "error",
			status: 402,
		});
	});
});
