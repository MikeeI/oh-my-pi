import { describe, expect, it } from "bun:test";
import { legacyTextToRichText, richTextToMarkdownView } from "../../../../src/atoms";
import { withCommandChip } from "../../../../src/ui/transcript/messages/user-message";

// MOMP-COMMAND-INVOCATION-DISPLAY: a typed file-command invocation shows its `/name` as a filled command chip.
describe("file-command chip", () => {
	it("marks only the leading command of a confirmed invocation", () => {
		const display = withCommandChip(richTextToMarkdownView(legacyTextToRichText("/review src/a.ts /tmp")));
		expect(display.text).toBe("/review src/a.ts /tmp");
		expect(display.termChips).toEqual([{ from: 0, to: 7, t: "/review", color: "#282a36", fill: "#c8a1ff" }]);
		expect(display.marks).toEqual([{ t: "/review", from: 0, to: 7, s: "customMessageLabel strong" }]);
	});

	it("keeps ordinary slash-looking prose unchipped", () => {
		expect(richTextToMarkdownView(legacyTextToRichText("/review src/a.ts")).termChips).toEqual([]);
	});
});
