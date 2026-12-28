import {
	BUNDLED_COMPACTION_PROMPT_TEMPLATES,
	type CompactionPromptTemplates,
} from "@oh-my-pi/pi-agent-core/compaction";
import { prompt } from "@oh-my-pi/pi-utils";
import { resolveUserPromptSource } from "./user-prompt-source";

/** Non-empty stand-ins, so validation also renders the template's conditional sections. */
const ANTHROPIC_INSTRUCTIONS_SAMPLE_INPUTS = {
	basePrompt: "summary prompt",
	customInstructions: "custom instructions",
	extraContext: "extra context",
};

/** Resolves profile-scoped compaction prompts; throws when a selected override is unusable or does not render. */
export function resolveUserCompactionPromptTemplates(agentDir: string): CompactionPromptTemplates {
	const resolveTemplate = (name: string, bundledSource: string, sampleInputs: prompt.TemplateContext): string => {
		const { source, filePath } = resolveUserPromptSource({ agentDir, kind: "compaction", name, bundledSource });
		if (filePath === undefined) return source;
		// A render failure during compaction would strand the session at its context limit.
		try {
			prompt.render(source, sampleInputs);
		} catch (error) {
			throw new Error(`Could not render ${name} compaction prompt: ${filePath}`, { cause: error });
		}
		return source;
	};
	return {
		summary: resolveTemplate("compaction-summary", BUNDLED_COMPACTION_PROMPT_TEMPLATES.summary, {}),
		updateSummary: resolveTemplate(
			"compaction-update-summary",
			BUNDLED_COMPACTION_PROMPT_TEMPLATES.updateSummary,
			{},
		),
		anthropicInstructions: resolveTemplate(
			"anthropic-compaction-instructions",
			BUNDLED_COMPACTION_PROMPT_TEMPLATES.anthropicInstructions,
			ANTHROPIC_INSTRUCTIONS_SAMPLE_INPUTS,
		),
	};
}
