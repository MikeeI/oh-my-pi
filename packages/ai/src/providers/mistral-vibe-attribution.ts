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
import type { Message, StreamOptions } from "../types";
import {
	VIBE_CLI_VERSION,
	VIBE_ORGANIZATION_HEADER,
	VIBE_USER_AGENT,
	VIBE_WORKSPACE_HEADER,
	type VibeOidcTenant,
} from "./mistral-vibe-oidc";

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
function vibeMessageId(messages: readonly Message[]): string {
	const user = messages.findLast(message => message.role === "user");
	const hash = createHash("sha256");
	if (user) {
		// Wire conversion drops timestamps and normalizes attachments. Count only
		// ties so tool calls and trimming older unrelated turns cannot shift the id.
		let occurrence = 0;
		for (const message of messages) {
			if (message.role === "user" && message.timestamp === user.timestamp) occurrence++;
		}
		hash.update(`${user.timestamp}:${occurrence}:`);
		if (typeof user.content === "string") hash.update(user.content);
		else
			for (const part of user.content) {
				hash.update(part.type);
				if (part.type === "text") hash.update(part.text);
				else if ("data" in part) hash.update(part.data);
			}
	}
	const digest = hash.digest("hex").slice(0, 32);
	return `user-turn-${digest}-1`;
}

/** Whether the operator asked for Vibe attribution through `compat.extraBody`. */
export function isVibeAttribution(compat: unknown): boolean {
	if (typeof compat !== "object" || compat === null || !("extraBody" in compat)) return false;
	const extraBody = compat.extraBody;
	if (typeof extraBody !== "object" || extraBody === null || !("metadata" in extraBody)) return false;
	const metadata = extraBody.metadata;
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
	messages: readonly Message[],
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
 * for cache affinity, the Vibe session's tenant headers, and no `x-session-id`,
 * which only omp sends. A caller-configured User-Agent wins.
 */
export function applyVibeHeaders(
	headers: Record<string, string>,
	sessionId: string | undefined,
	tenant: VibeOidcTenant | undefined,
): void {
	headers["User-Agent"] ??= VIBE_USER_AGENT;
	if (sessionId) headers[VIBE_AFFINITY_HEADER] = sessionId;
	if (tenant) {
		headers[VIBE_ORGANIZATION_HEADER] = tenant.organizationId;
		headers[VIBE_WORKSPACE_HEADER] = tenant.workspaceId;
	}
	for (const name of Object.keys(headers)) {
		if (name.toLowerCase() === GENERIC_SESSION_HEADER) delete headers[name];
	}
}
