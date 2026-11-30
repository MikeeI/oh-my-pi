/**
 * The host's Markdown look: what `renderMarkdownFrame` draws with where a
 * caller leaves a display option unset, so every Markdown
 * surface follows the host's settings. Reactive: a painter that renders
 * Markdown repaints when it changes.
 */
import { signal } from "../../reactive";

/** Palette hues, Mermaid diagrams, framed code and scoped foreground colors. */
export interface MarkdownLook {
	readonly colorful: boolean;
	readonly mermaid: boolean;
	readonly linkUrls: boolean;
	/** Draw code blocks as dashed hairlines instead of literal fence rows. */
	readonly codeFrame?: boolean;
	/** `<span style="color:#rrggbb">` foreground scopes (MOMP `tui.textColors`, off by default). */
	readonly textColors: boolean;
}

const look = signal<MarkdownLook>({
	colorful: true,
	mermaid: true,
	linkUrls: true,
	codeFrame: false,
	textColors: false,
});

/** The host's Markdown look (reactive); a new object on every change. */
export function markdownLook(): MarkdownLook {
	return look();
}

/** Set display defaults for every Markdown surface that uses the host's look. */
export function setMarkdownLook(input: Omit<MarkdownLook, "textColors"> & { readonly textColors?: boolean }): void {
	const next: MarkdownLook = { ...input, textColors: input.textColors ?? false };
	const current = look();
	if (
		current.colorful !== next.colorful ||
		current.mermaid !== next.mermaid ||
		current.linkUrls !== next.linkUrls ||
		(current.codeFrame ?? false) !== (next.codeFrame ?? false) ||
		current.textColors !== next.textColors
	)
		look.set(next);
}
