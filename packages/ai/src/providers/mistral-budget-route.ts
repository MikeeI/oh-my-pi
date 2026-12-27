/**
 * Chooses which monthly Mistral budget pays for a Vibe-attributed request.
 *
 * Mistral keeps two separate allowances and never falls over between them: a
 * request with the Vibe marker is refused once the Vibe budget is spent, even
 * while API budget remains, and the reverse holds without the marker. The order
 * here is API budget, then Vibe budget, then API again, where only
 * pay-as-you-go can still serve it.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { getEnvApiKey } from "../env-api-key";
import type { AssistantMessageEvent, Context, Model, StreamOptions } from "../types";
import { mistralBudgetUrl } from "../usage/mistral";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { isVibeAttribution } from "./mistral-vibe-attribution";
import { VIBE_ORGANIZATION_HEADER, VIBE_WORKSPACE_HEADER } from "./mistral-vibe-oidc";

type MistralBudgetRoute = "api" | "vibe";
type CompletionsModel = Model<"openai-completions">;

const BUDGET_ROUTE_TTL_MS = 60_000;
/** Bounds how long an unresponsive billing endpoint can hold back a completion. */
const BUDGET_FETCH_TIMEOUT_MS = 2_000;
const PAYMENT_REQUIRED_STATUS = 402;

interface CachedBudgetRoute {
	route: Promise<MistralBudgetRoute>;
	expiresAt: number;
}

interface BudgetAccount {
	cacheKey: string;
	url: string;
	headers: Record<string, string>;
}

const routesByAccount = new Map<string, CachedBudgetRoute>();

function hasBudgetLeft(budget: unknown): boolean {
	// Plans without an allowance report a zero budget, not a spent one.
	return (
		isRecord(budget) &&
		typeof budget.initial_budget === "number" &&
		budget.initial_budget > 0 &&
		typeof budget.usage_percentage === "number" &&
		budget.usage_percentage < 100
	);
}

function budgetAccount(model: CompletionsModel, options: StreamOptions | undefined): BudgetAccount {
	const bearer = options?.apiKey || getEnvApiKey(model.provider) || "";
	const url = mistralBudgetUrl(model.baseUrl);
	const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${bearer}` };
	const organizationId = options?.headers?.[VIBE_ORGANIZATION_HEADER];
	const workspaceId = options?.headers?.[VIBE_WORKSPACE_HEADER];
	if (!organizationId || !workspaceId) return { cacheKey: `${url}\n${bearer}`, url, headers };
	headers[VIBE_ORGANIZATION_HEADER] = organizationId;
	headers[VIBE_WORKSPACE_HEADER] = workspaceId;
	// The OIDC bearer rotates every 15 minutes; its tenant is the stable identity.
	return { cacheKey: `${url}\n${organizationId}\n${workspaceId}`, url, headers };
}

async function fetchBudgetRoute(
	account: BudgetAccount,
	fetchImpl: NonNullable<StreamOptions["fetch"]>,
	previous: CachedBudgetRoute | undefined,
): Promise<MistralBudgetRoute> {
	try {
		// No caller signal: concurrent requests share this lookup, so one abort must not decide for all.
		const response = await fetchImpl(account.url, {
			headers: account.headers,
			signal: AbortSignal.timeout(BUDGET_FETCH_TIMEOUT_MS),
		});
		if (response.ok) {
			const payload: unknown = await response.json();
			if (isRecord(payload) && (isRecord(payload.api_budget) || isRecord(payload.vibe_budget))) {
				return !hasBudgetLeft(payload.api_budget) && hasBudgetLeft(payload.vibe_budget) ? "vibe" : "api";
			}
		}
		logger.warn("Mistral budget lookup returned no budgets", { status: response.status });
	} catch (error) {
		logger.warn("Mistral budget lookup failed", { error: String(error) });
	}
	// Without a known budget, Vibe comes first: guessing API could bill pay-as-you-go while Vibe has room.
	return previous ? await previous.route : "vibe";
}

function resolveBudgetRoute(
	account: BudgetAccount,
	fetchImpl: NonNullable<StreamOptions["fetch"]>,
): Promise<MistralBudgetRoute> {
	const cached = routesByAccount.get(account.cacheKey);
	if (cached && cached.expiresAt > Date.now()) return cached.route;
	const route = fetchBudgetRoute(account, fetchImpl, cached);
	routesByAccount.set(account.cacheKey, { route, expiresAt: Date.now() + BUDGET_ROUTE_TTL_MS });
	return route;
}

/** Drops all operator metadata: Mistral also bills Vibe for any non-empty `call_type`. */
function withoutVibeMarker(model: CompletionsModel): CompletionsModel {
	const strip = <C extends { extraBody?: Record<string, unknown> }>(compat: C): C => {
		const { metadata: _metadata, ...extraBody } = compat.extraBody ?? {};
		return { ...compat, extraBody };
	};
	const compat = strip(model.compat);
	// Thinking requests swap in this second compat view, which carries its own copy of the marker.
	if (compat.whenThinking) compat.whenThinking = strip(compat.whenThinking);
	return { ...model, compat };
}

/**
 * Wraps a single-attempt completions stream with budget routing. Requests
 * without the operator's Vibe marker pass through unchanged. A 402 before any
 * output switches to the other budget once; a second 402 reaches the caller.
 */
export function withMistralBudgetRoute<O extends StreamOptions>(
	attempt: (model: CompletionsModel, context: Context, options?: O) => AssistantMessageEventStream,
): (model: CompletionsModel, context: Context, options?: O) => AssistantMessageEventStream {
	return (model, context, options) => {
		if (!isVibeAttribution(model.compat)) return attempt(model, context, options);
		const outer = new AssistantMessageEventStream();
		const attemptOn = (route: MistralBudgetRoute) =>
			attempt(route === "vibe" ? model : withoutVibeMarker(model), context, options);
		void (async () => {
			try {
				const account = budgetAccount(model, options);
				const route = await resolveBudgetRoute(account, options?.fetch ?? fetch);
				let inner = attemptOn(route);
				let firstEvent: AssistantMessageEvent | undefined;
				for await (const event of inner) {
					firstEvent = event;
					break;
				}
				if (firstEvent?.type === "error" && firstEvent.error.errorStatus === PAYMENT_REQUIRED_STATUS) {
					const other: MistralBudgetRoute = route === "api" ? "vibe" : "api";
					logger.debug("Mistral budget refused the request; switching", { from: route, to: other });
					routesByAccount.set(account.cacheKey, {
						route: Promise.resolve(other),
						expiresAt: Date.now() + BUDGET_ROUTE_TTL_MS,
					});
					inner = attemptOn(other);
				} else if (firstEvent) {
					outer.push(firstEvent);
				}
				for await (const event of inner) outer.push(event);
				if (!outer.done) outer.end(await inner.result());
			} catch (error) {
				outer.fail(error);
			}
		})();
		return outer;
	};
}
