import { prompt } from "@oh-my-pi/pi-utils";
import subagentSystemPromptTemplate from "../prompts/system/subagent-system-prompt.md" with { type: "text" };
import type { SystemPromptTransform } from "../sdk";
import {
	type DynamicPromptPart,
	discoverSubagentBaseSystemPromptTemplate,
	discoverSubagentSystemPromptTemplate,
	resolvePromptInput,
} from "../system-prompt";
import { normalizeSchema } from "../tools/jtd-to-json-schema";
import { shortenPath } from "../utils/render-utils";
import type { WorkPoolYieldItem } from "./workpool-yield";
import type { TaskPendingJobs } from "./settings";

export interface SubagentIrcRoster {
	peers: Array<{
		id: string;
		displayName: string;
		kind: string;
		status: string;
		activity?: string;
	}>;
	parkedCount: number;
	omittedCount: number;
}

export interface SubagentSystemPromptInput {
	agent: string;
	structured: boolean;
	context?: string;
	planReference?: { path: string; content: string };
	worktree?: string;
	/** The Child's logical working directory; rendered when no isolated worktree applies. */
	cwd?: string;
	outputSchema?: unknown;
	outputSchemaOverridesAgent?: boolean;
	/** `task.pendingJobs` as the run applies it; unset when the run waits for its jobs. */
	pendingJobs?: TaskPendingJobs;
	workPoolYieldItems?: () => readonly WorkPoolYieldItem[];
	ircRoster?: (defaultPrompt: readonly string[]) => SubagentIrcRoster | undefined;
	ircSelfId?: string;
	/** Receives each rendered wrapper block with the roster it shows, so a warm revive can render it again. */
	onIrcRender?: (block: string, roster: SubagentIrcRoster) => void;
}

export interface ResolvedSubagentSystemPrompt {
	systemPromptTemplate?: string;
	resolvedSystemPromptTemplate?: string;
	wrapperTemplatePath?: string;
	wrapperTemplate: string;
}

export async function resolveSubagentSystemPrompt(cwd: string): Promise<ResolvedSubagentSystemPrompt> {
	const [systemPromptTemplate, wrapperTemplatePath] = await Promise.all([
		discoverSubagentBaseSystemPromptTemplate(cwd),
		discoverSubagentSystemPromptTemplate(cwd),
	]);
	const resolvedSystemPromptTemplate = await resolvePromptInput(
		systemPromptTemplate,
		"subagent system prompt template",
		{ strictTemplateFile: true },
	);
	let wrapperTemplate = subagentSystemPromptTemplate;
	if (wrapperTemplatePath) {
		try {
			wrapperTemplate = await Bun.file(wrapperTemplatePath).text();
		} catch (error) {
			throw new Error(`Could not read subagent system prompt template: ${shortenPath(wrapperTemplatePath)}`, {
				cause: error,
			});
		}
		if (wrapperTemplate.replace(/^\uFEFF/, "").trim().length === 0) {
			throw new Error(`Subagent system prompt template is empty: ${shortenPath(wrapperTemplatePath)}`);
		}
	}

	// Warm revivers retain only these source bytes, not callbacks closing over the spawning run.
	return { systemPromptTemplate, resolvedSystemPromptTemplate, wrapperTemplatePath, wrapperTemplate };
}

function renderSubagentWrapper(resolved: ResolvedSubagentSystemPrompt, data: prompt.TemplateContext): string {
	try {
		return prompt.render(resolved.wrapperTemplate, data);
	} catch (error) {
		if (!resolved.wrapperTemplatePath) throw error;
		// A selected wrapper is mandatory; name it so stale helpers in profile or project templates are actionable.
		throw new Error(
			`Could not render subagent system prompt template ${shortenPath(resolved.wrapperTemplatePath)}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

export function createSubagentSystemPromptTransform(
	resolved: ResolvedSubagentSystemPrompt,
	input: SubagentSystemPromptInput,
): SystemPromptTransform {
	const { normalized: outputSchema } = normalizeSchema(input.outputSchema);
	const source = resolved.wrapperTemplatePath ? "SUBAGENT-SYSTEM.template.md" : "subagent-system-prompt.md";

	return result => {
		const ircRoster = input.ircRoster?.(result.systemPrompt);
		const wrapper = renderSubagentWrapper(resolved, {
			agent: input.agent,
			structured: input.structured,
			context: input.context?.trim() ?? "",
			planReference: input.planReference?.content ?? "",
			planReferencePath: input.planReference?.path ?? "",
			worktree: input.worktree ?? "",
			cwd: input.cwd ?? "",
			outputSchema,
			outputSchemaOverridesAgent: input.outputSchemaOverridesAgent === true,
			pendingJobs: input.pendingJobs,
			workPoolYieldItems: input.workPoolYieldItems?.() ?? [],
			ircPeers: ircRoster?.peers ?? [],
			ircParkedCount: ircRoster?.parkedCount ?? 0,
			ircOmittedCount: ircRoster?.omittedCount ?? 0,
			ircSelfId: input.ircSelfId ?? "",
		});
		if (ircRoster) input.onIrcRender?.(wrapper, ircRoster);
		// Per-spawn wrapper text follows the shared base and project blocks so Child prefixes remain cache-stable.
		const providerBlockIndex = result.systemPrompt.length;
		const wrapperPart: DynamicPromptPart = {
			id: "subagent-wrapper",
			source,
			providerBlockIndex,
			text: wrapper,
		};
		return {
			...result,
			systemPrompt: [...result.systemPrompt, wrapper],
			dynamicParts: [...result.dynamicParts, wrapperPart],
		};
	};
}
