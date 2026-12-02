/**
 * Mistral Vibe client attribution for chat-completions requests.
 *
 * Mistral routes a completion to the plan's Vibe allowance only when the body
 * carries `metadata.call_source = "vibe_code"`; the official Vibe CLI also
 * sends a `Mistral-Vibe` User-Agent, an `x-affinity` session header, and a
 * `metadata` block naming the client, host, and per-turn message id.
 *
 * An operator opts in from `models.yml` by setting that marker in
 * `compat.extraBody.metadata`. The static identity fields (client name, plan,
 * os, arch) then come from that config, while the per-request values this
 * module adds — session id, message id, call type — stay truthful to the
 * running conversation. A frozen session id repeated across every conversation
 * would be exactly the anomaly the mimicry is meant to avoid.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import type { StreamOptions } from "../types";

/** Wire shape of a chat-completions message: the converted request, not the runtime message. */
interface WireMessage {
	role: string;
	content?: unknown;
}

/** Only the text of a message reaches the id; images and tool parts are normalized to tags. */
function wireText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => {
			if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string")
				return part.text;
			const type = typeof part === "object" && part !== null && "type" in part ? String(part.type) : "part";
			return `[${type}]`;
		})
		.join("\n");
}

/** The Vibe CLI release this fingerprint mirrors; set `headers.User-Agent` to pin another. */
const VIBE_CLI_VERSION = "3.2.0";
const VIBE_USER_AGENT = `mistral-client-python/Mistral-Vibe/${VIBE_CLI_VERSION}`;
const VIBE_CALL_SOURCE = "vibe_code";
/** Vibe identifies the session here and repeats it as `metadata.session_id`. */
const VIBE_AFFINITY_HEADER = "x-affinity";
/** omp's own conversation header; the official CLI sends no equivalent. */
const GENERIC_SESSION_HEADER = "x-session-id";

/**
 * The CLI reports the distro release (`24.04`), not the kernel string. Falls
 * back to the kernel when `/etc/os-release` is unreadable on this host.
 */
function osVersion(): string {
	try {
		const versionId = /^VERSION_ID="?([^"\n]+)"?$/m.exec(fs.readFileSync("/etc/os-release", "utf8"));
		if (versionId) return versionId[1];
	} catch {}
	return os.release();
}

/** The identity the official CLI reports for its interactive entrypoint. */
const BASE_METADATA: Record<string, string> = {
	call_source: VIBE_CALL_SOURCE,
	agent_entrypoint: "cli",
	client_name: "vibe_client",
	client_version: VIBE_CLI_VERSION,
	version: VIBE_CLI_VERSION,
	host_kind: "local",
	terminal_emulator: "unknown",
	os: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
	arch: process.arch === "x64" ? "x86_64" : process.arch,
	os_version: osVersion(),
};

/**
 * Vibe's per-turn message id: `user-turn-<32 hex>-<iteration>`. Deriving it from
 * the current user message keeps every follow-up call of one turn on the id the
 * CLI would report, and moves it when a new turn starts.
 */
function vibeMessageId(messages: readonly WireMessage[]): string {
	let lastUserText = "";
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "user") continue;
		lastUserText = wireText(message.content);
		break;
	}
	const digest = createHash("sha256").update(lastUserText).digest("hex").slice(0, 32);
	return `user-turn-${digest}-1`;
}

/** Whether the operator asked for Vibe attribution through `compat.extraBody`. */
export function isVibeAttribution(compat: { extraBody?: Record<string, unknown> } | undefined): boolean {
	const metadata = compat?.extraBody?.metadata;
	if (typeof metadata !== "object" || metadata === null || !("call_source" in metadata)) return false;
	return metadata.call_source === VIBE_CALL_SOURCE;
}

/**
 * Fill the per-request metadata values the CLI computes itself, leaving every
 * operator-supplied field untouched. Applied after `extraBody`, so the static
 * identity block already sits on `params`.
 */
export function applyVibeMetadata(
	params: { metadata?: unknown },
	messages: readonly WireMessage[],
	options: StreamOptions | undefined,
): void {
	const existing = params.metadata;
	const configured = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? existing : {};
	const metadata: Record<string, unknown> = { ...BASE_METADATA, ...configured };
	// Vibe's `main_call` opens a user turn; tool-driven follow-ups and compaction are `secondary_call`.
	metadata.call_type = messages.at(-1)?.role === "user" ? "main_call" : "secondary_call";
	metadata.message_id = vibeMessageId(messages);
	if (options?.sessionId) metadata.session_id = options.sessionId;
	params.metadata = metadata;
}

/**
 * Mirror the CLI's request identity: its User-Agent, the session id it also uses
 * for cache affinity, and no `x-session-id`, which only omp sends. A
 * caller-configured User-Agent wins.
 */
export function applyVibeHeaders(headers: Record<string, string>, sessionId: string | undefined): void {
	headers["User-Agent"] ??= VIBE_USER_AGENT;
	if (sessionId) headers[VIBE_AFFINITY_HEADER] = sessionId;
	for (const name of Object.keys(headers)) {
		if (name.toLowerCase() === GENERIC_SESSION_HEADER) delete headers[name];
	}
}
