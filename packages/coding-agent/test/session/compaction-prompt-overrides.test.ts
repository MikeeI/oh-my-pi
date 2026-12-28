import { expect, it } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
	type SummaryOptions,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { resolveUserCompactionPromptTemplates } from "../../src/prompts/compaction-prompt-source";

const model = getBundledModel("anthropic", "claude-opus-5-5");
const history = [{ role: "user" as const, content: "long history", timestamp: 1 }];

/** The instructions each summarization request carried, local prompt text or native `instructions`. */
function recordInstructions() {
	const sent: string[] = [];
	const completeImpl = (async (_model: unknown, context: Context, options: SimpleStreamOptions) => {
		const native = options.anthropicCompaction;
		sent.push(native?.instructions ?? JSON.stringify(context.messages));
		return {
			...createAssistantMessage("summary"),
			...(native && {
				providerPayload: {
					type: "anthropicCompaction",
					provider: "anthropic",
					content: "summary",
					signature: "signature",
				},
				stopDetails: { type: "compaction" },
			}),
		};
	}) as SummaryOptions["completeImpl"];
	return { sent, completeImpl };
}

it("sends profile compaction prompts on the local and Anthropic-native paths and rejects unusable ones", async () => {
	using profile = TempDir.createSync("omp-compaction-prompts-");
	const override = (name: string) => profile.join("prompts", "compaction", `${name}.md`);
	await Bun.write(override("compaction-summary"), "Profile summary policy.");
	await Bun.write(override("compaction-update-summary"), "Profile update policy.");
	await Bun.write(override("anthropic-compaction-instructions"), "Profile wrapper.\n{{basePrompt}}");
	const { sent, completeImpl } = recordInstructions();
	const options: SummaryOptions = {
		completeImpl,
		promptTemplates: resolveUserCompactionPromptTemplates(profile.path()),
	};

	await generateSummary(history, model, 10_000, "key", undefined, undefined, undefined, options);
	await generateSummary(history, model, 10_000, "key", undefined, undefined, "previous", options);
	const preparation: CompactionPreparation = {
		firstKeptEntryId: "kept",
		messagesToSummarize: history,
		turnPrefixMessages: [],
		recentMessages: [createAssistantMessage("recent")],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
	};
	await compact(preparation, model, "key", undefined, undefined, options);

	expect(sent[0]).toContain("Profile summary policy.");
	expect(sent[1]).toContain("Profile update policy.");
	expect(sent[1]).not.toContain("Profile summary policy.");
	expect(sent[2]).toBe("Profile wrapper.\nProfile summary policy.");

	await Bun.write(override("compaction-summary"), "Keep {{unknownInput}}.");
	expect(() => resolveUserCompactionPromptTemplates(profile.path())).toThrow(
		"Could not render compaction-summary compaction prompt",
	);
});
