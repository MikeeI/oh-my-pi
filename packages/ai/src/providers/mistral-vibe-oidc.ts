/**
 * Mistral Vibe CLI OIDC session, read from the Vibe CLI's own token store.
 *
 * `api.mistral.ai` bills a completion to the plan's Vibe allowance only for the
 * session's ID token (the access token is refused with 401) and only together
 * with the `x-external-organization-id` / `x-external-workspace-id` tenant
 * headers, as measured in `MISTRAL-API.md`. Refresh tokens rotate on every
 * refresh, so the store is shared with the Vibe CLI: a refresh runs under
 * Vibe's cross-process lock and writes its rotated bundle back
 * compare-and-swap instead of keeping a second copy that would invalidate
 * the CLI's session.
 *
 * The lent login carries the tenant as `orgId` (organization) and `projectId`
 * (workspace), so an auth-broker client without a local Vibe store still sends
 * both headers: {@link encodeVibeOidcApiKey} folds them into the request key.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import type { CredentialSource, SourcedCredential, SourcedOAuthCredential } from "../auth/types";
import type { OAuthCredentials } from "../registry/oauth/types";
import * as AIError from "../error";
import type { FetchImpl } from "../types";
import { isRecord } from "../utils";

const PROVIDER = "mistral";
const VIBE_HOME_ENV = "VIBE_HOME";
const OIDC_STORE_FILE = "oidc_tokens.json";
const OIDC_ENTRY_KEY = "cli-oidc:v1:tokens";
const VIBE_OIDC_ISSUER = "https://auth.mistral.ai";
const VIBE_OIDC_CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
const VIBE_OIDC_AUDIENCE = "https://api.mistral.ai";
const OIDC_TOKEN_ENDPOINT = "https://auth.mistral.ai/oauth2/token";
/** Credential-source key; stable across token rotation so session pins keep their row. */
const SOURCE_KEY = "cli-oidc:v1";
/** The Vibe CLI's own leeway before a stored token counts as expired. */
const TOKEN_EXPIRY_LEEWAY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_LOCK_TIMEOUT_MS = 30_000;
const STORE_LOCK_TIMEOUT_MS = 5_000;
const MAX_STORE_BYTES = 1024 * 1024;
/** The Vibe CLI release whose request fingerprint and refresh flow this mirrors. */
export const VIBE_CLI_VERSION = "3.2.4";
export const VIBE_USER_AGENT = `mistral-client-python/Mistral-Vibe/${VIBE_CLI_VERSION}`;
/** Tenant the Vibe OIDC session acts in; an OIDC bearer without them is refused. */
export const VIBE_ORGANIZATION_HEADER = "x-external-organization-id";
export const VIBE_WORKSPACE_HEADER = "x-external-workspace-id";
/** Request-key prefix of an OIDC ID token bundled with its tenant; real Mistral API keys never carry it. */
const VIBE_OIDC_KEY_PREFIX = "vibe-oidc:";

/** The organization and workspace the Vibe sign-in acts in. */
export interface VibeOidcTenant {
	organizationId: string;
	workspaceId: string;
}

interface VibeOidcBundle {
	readonly raw: Record<string, unknown>;
	readonly issuer: string;
	readonly clientId: string;
	readonly aud: string;
	readonly subject: string;
	readonly idToken: string;
	readonly refreshToken: string | undefined;
	readonly idTokenExpiresAtMs: number;
	readonly email: string | undefined;
	readonly tenant: VibeOidcTenant | undefined;
	/** Token material compared for compare-and-swap; the tenant is not token material. */
	readonly materialKey: string;
}

interface OidcStore {
	readonly entries: Record<string, string>;
	readonly bundle: VibeOidcBundle | undefined;
}

function vibeHomeDir(): string {
	const configured = process.env[VIBE_HOME_ENV]?.trim();
	if (!configured) return path.join(os.homedir(), ".vibe");
	const expanded =
		configured === "~"
			? os.homedir()
			: configured.startsWith("~/")
				? path.join(os.homedir(), configured.slice(2))
				: configured;
	return path.resolve(expanded);
}

function reloginError(message: string): AIError.OAuthError {
	return new AIError.OAuthError(message, { kind: "token-refresh", provider: PROVIDER, definitive: true });
}

function refreshError(message: string, cause?: unknown): AIError.OAuthError {
	// Not definitive: the stored session survives a transient refresh failure.
	return new AIError.OAuthError(message, { kind: "token-refresh", provider: PROVIDER, definitive: false, cause });
}

function nonemptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function decodeJwtClaims(token: string): Record<string, unknown> | undefined {
	const payload = token.split(".")[1];
	if (!payload) return undefined;
	try {
		const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Identity and expiry claims a Vibe ID token must carry; a mismatch means a foreign or corrupt token. */
function matchesVibeIdTokenClaims(claims: Record<string, unknown>, subject: string | undefined): boolean {
	if (claims.iss !== VIBE_OIDC_ISSUER) return false;
	if (claims.aud !== VIBE_OIDC_CLIENT_ID && !(Array.isArray(claims.aud) && claims.aud.includes(VIBE_OIDC_CLIENT_ID)))
		return false;
	if (!nonemptyString(claims.sub)) return false;
	if (subject !== undefined && claims.sub !== subject) return false;
	return typeof claims.exp === "number" && Number.isFinite(claims.exp);
}

function parseTenant(value: unknown): VibeOidcTenant | undefined {
	if (!isRecord(value)) return undefined;
	const organizationId = value.organization_id;
	const workspaceId = value.workspace_id;
	if (!nonemptyString(organizationId) || !nonemptyString(workspaceId)) return undefined;
	return { organizationId, workspaceId };
}

function tokenMaterialKey(raw: Record<string, unknown>): string {
	return JSON.stringify([
		raw.issuer,
		raw.client_id,
		raw.audience,
		raw.subject,
		raw.session_id,
		raw.access_token,
		raw.refresh_token,
		raw.id_token,
		raw.expires_at,
		raw.id_token_expires_at,
	]);
}

/** Parse one `cli-oidc:v1:tokens` entry; an invalid or foreign entry is ignored, never trusted. */
function parseOidcBundle(entryRaw: string): VibeOidcBundle | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(entryRaw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || parsed.version !== 1) return undefined;
	if (
		parsed.issuer !== VIBE_OIDC_ISSUER ||
		parsed.client_id !== VIBE_OIDC_CLIENT_ID ||
		parsed.audience !== VIBE_OIDC_AUDIENCE
	) {
		return undefined;
	}
	if (!nonemptyString(parsed.subject) || !nonemptyString(parsed.id_token)) return undefined;
	const claims = decodeJwtClaims(parsed.id_token);
	if (!claims || !matchesVibeIdTokenClaims(claims, parsed.subject)) return undefined;
	const idTokenExpiresAtMs = (claims.exp as number) * 1000;
	const refreshToken = nonemptyString(parsed.refresh_token) ? parsed.refresh_token : undefined;
	const email = nonemptyString(claims.email) ? claims.email : undefined;
	return {
		raw: parsed,
		issuer: parsed.issuer,
		clientId: parsed.client_id,
		aud: parsed.audience,
		subject: parsed.subject,
		idToken: parsed.id_token,
		refreshToken,
		idTokenExpiresAtMs,
		email,
		tenant: parseTenant(parsed.tenant),
		materialKey: tokenMaterialKey(parsed),
	};
}

async function readOidcStore(storePath = path.join(vibeHomeDir(), OIDC_STORE_FILE)): Promise<OidcStore | undefined> {
	let text: string;
	try {
		const stat = await fs.stat(storePath);
		if (!stat.isFile() || stat.size > MAX_STORE_BYTES) return undefined;
		text = await fs.readFile(storePath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) return undefined;
	const entries: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed.entries)) {
		if (typeof value !== "string") return undefined;
		entries[key] = value;
	}
	const entryRaw = entries[OIDC_ENTRY_KEY];
	return { entries, bundle: typeof entryRaw === "string" ? parseOidcBundle(entryRaw) : undefined };
}

async function readOidcBundle(): Promise<VibeOidcBundle | undefined> {
	return (await readOidcStore())?.bundle;
}

/**
 * The request key for a Vibe OIDC login: the ID token plus its tenant, so the
 * request path can send the tenant headers on any host. A login without a
 * tenant (or any other `mistral` OAuth row) keys by its bare access token.
 */
export function encodeVibeOidcApiKey(credentials: OAuthCredentials): string {
	if (!credentials.orgId || !credentials.projectId) return credentials.access;
	const payload = { token: credentials.access, organizationId: credentials.orgId, workspaceId: credentials.projectId };
	return `${VIBE_OIDC_KEY_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
}

/** The bearer and tenant inside an {@link encodeVibeOidcApiKey} key; undefined for any other key. */
export function decodeVibeOidcApiKey(
	apiKey: string | undefined,
): { token: string; tenant: VibeOidcTenant } | undefined {
	if (!apiKey?.startsWith(VIBE_OIDC_KEY_PREFIX)) return undefined;
	const parsed: unknown = JSON.parse(Buffer.from(apiKey.slice(VIBE_OIDC_KEY_PREFIX.length), "base64url").toString());
	if (
		!isRecord(parsed) ||
		typeof parsed.token !== "string" ||
		typeof parsed.organizationId !== "string" ||
		typeof parsed.workspaceId !== "string"
	) {
		throw new AIError.ConfigurationError("Malformed Mistral Vibe OIDC request key");
	}
	return { token: parsed.token, tenant: { organizationId: parsed.organizationId, workspaceId: parsed.workspaceId } };
}

function isUsable(bundle: VibeOidcBundle, nowMs = Date.now()): boolean {
	return bundle.idTokenExpiresAtMs > nowMs + TOKEN_EXPIRY_LEEWAY_MS;
}

/** POST the refresh grant; returns the parsed token response or throws a classified OAuthError. */
async function postRefreshGrant(
	refreshToken: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: refreshToken,
		client_id: VIBE_OIDC_CLIENT_ID,
	});
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let response: Response;
	let payload: unknown;
	try {
		response = await fetchImpl(OIDC_TOKEN_ENDPOINT, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
				"User-Agent": VIBE_USER_AGENT,
			},
			body,
			signal: requestSignal,
		});
		payload = await response.json().catch(() => undefined);
	} catch (error) {
		if (signal?.aborted) throw error;
		throw refreshError("Mistral Vibe OIDC refresh request failed; retry later", error);
	}
	const oauthCode = isRecord(payload) && typeof payload.error === "string" ? payload.error : undefined;
	if (oauthCode === "invalid_grant") {
		throw reloginError("Mistral Vibe sign-in was rejected by the identity provider; sign in again with the Vibe CLI");
	}
	if (!response.ok) {
		const transient =
			response.status === 408 ||
			response.status === 429 ||
			response.status >= 500 ||
			oauthCode === "temporarily_unavailable" ||
			oauthCode === "server_error";
		const message = transient
			? "Mistral Vibe OIDC refresh temporarily unavailable; retry later"
			: `Mistral Vibe OIDC refresh failed with HTTP ${response.status}`;
		const error = new AIError.OAuthError(message, {
			kind: "token-refresh",
			provider: PROVIDER,
			status: response.status,
			code: oauthCode,
			definitive: !transient,
		});
		throw error;
	}
	if (!isRecord(payload)) throw refreshError("Mistral Vibe OIDC refresh returned an unreadable response");
	return payload;
}

async function writeOidcStore(storePath: string, entries: Record<string, string>): Promise<void> {
	const directory = path.dirname(storePath);
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const temporary = path.join(directory, `.${OIDC_STORE_FILE}.${randomUUID()}.tmp`);
	try {
		await fs.writeFile(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600, flag: "wx" });
		await fs.rename(temporary, storePath);
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

/**
 * Exchange `current.refreshToken` and write the rotated bundle back into the
 * Vibe store if it is still the one the refresh started from. A peer rotation
 * that landed first wins: its bundle is returned instead of overwriting it.
 */
async function exchangeAndSaveBundle(
	current: VibeOidcBundle,
	signal: AbortSignal | undefined,
	fetchImpl: FetchImpl,
): Promise<VibeOidcBundle> {
	if (!current.refreshToken)
		throw reloginError("Mistral Vibe OIDC credentials have no refresh token; sign in again with the Vibe CLI");
	let payload: Record<string, unknown>;
	try {
		payload = await postRefreshGrant(current.refreshToken, fetchImpl, signal);
	} catch (error) {
		if (error instanceof AIError.OAuthError && error.definitive) {
			// A peer may have rotated between our read and the refresh call; reuse its bundle.
			const peer = await readOidcBundle();
			if (peer && peer.refreshToken !== current.refreshToken && isUsable(peer)) return peer;
		}
		throw error;
	}
	const idToken = payload.id_token;
	const accessToken = payload.access_token;
	const refreshToken = payload.refresh_token;
	const expiresIn = payload.expires_in;
	if (!nonemptyString(idToken) || !nonemptyString(accessToken)) {
		throw refreshError("Mistral Vibe OIDC refresh response is missing tokens");
	}
	if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
		throw refreshError("Mistral Vibe OIDC refresh response is missing expires_in");
	}
	const claims = decodeJwtClaims(idToken);
	if (!claims || !matchesVibeIdTokenClaims(claims, current.subject)) {
		throw refreshError("Mistral Vibe OIDC refresh returned a token for another identity");
	}
	const updatedRaw: Record<string, unknown> = {
		...current.raw,
		access_token: accessToken,
		id_token: idToken,
		refresh_token: nonemptyString(refreshToken) ? refreshToken : current.refreshToken,
		expires_at: Date.now() / 1000 + expiresIn,
		id_token_expires_at: claims.exp,
	};
	const updatedEntry = JSON.stringify(updatedRaw);
	const storePath = path.join(vibeHomeDir(), OIDC_STORE_FILE);
	let saved: VibeOidcBundle | undefined;
	// Vibe's hidden sibling lock (`.oidc_tokens.json.lock`) wraps every store write.
	await withFileLock(
		path.join(vibeHomeDir(), `.${OIDC_STORE_FILE}`),
		async () => {
			const latest = await readOidcStore(storePath);
			const latestBundle = latest?.bundle;
			if (!latest || !latestBundle || latestBundle.materialKey !== current.materialKey) {
				// Another writer changed the session; reuse its usable token instead of clobbering it.
				if (latestBundle && latestBundle.materialKey !== current.materialKey && isUsable(latestBundle)) {
					saved = latestBundle;
					return;
				}
				throw refreshError("Mistral Vibe OIDC credentials changed during refresh; retry");
			}
			await writeOidcStore(storePath, { ...latest.entries, [OIDC_ENTRY_KEY]: updatedEntry });
			saved = parseOidcBundle(updatedEntry);
			if (!saved) throw refreshError("Mistral Vibe OIDC credentials could not be written back");
		},
		{ retries: STORE_LOCK_TIMEOUT_MS / 100, retryDelayMs: 100, signal },
	);
	if (!saved) throw refreshError("Mistral Vibe OIDC refresh did not persist");
	return saved;
}

/**
 * Refresh the stored session under Vibe's own cross-process refresh lock.
 * The lock is Vibe's hidden sibling file, so OMP and the Vibe CLI never spend
 * the same rotating refresh token twice; a peer's newer bundle is reused
 * rather than refreshed again.
 */
async function refreshBundle(
	seen: VibeOidcBundle,
	signal: AbortSignal | undefined,
	fetchImpl: FetchImpl,
): Promise<VibeOidcBundle> {
	const locked = await withFileLock(
		// Vibe's `.oidc_tokens.json.refresh.lock`: the same rotating refresh token is spent by one process only.
		path.join(vibeHomeDir(), `.${OIDC_STORE_FILE}.refresh`),
		async () => {
			const current = await readOidcBundle();
			if (!current) throw reloginError("Mistral Vibe OIDC credentials are missing; sign in again with the Vibe CLI");
			if (current.materialKey !== seen.materialKey && isUsable(current)) return current;
			return await exchangeAndSaveBundle(current, signal, fetchImpl);
		},
		{ retries: REFRESH_LOCK_TIMEOUT_MS / 100, retryDelayMs: 100, signal },
	).catch(error => {
		if (error instanceof AIError.OAuthError) throw error;
		if (signal?.aborted) throw error;
		throw refreshError("Could not acquire the Mistral Vibe refresh lock; retry later", error);
	});
	return locked;
}

/**
 * Lends the machine's Vibe CLI session to the `mistral` provider. The source
 * never stores a copy: refreshes land in the Vibe store, and a 401 or expiry
 * asks {@link fetch} for the store's current token.
 */
export function mistralVibeOidcCredentialSource(fetchImpl: FetchImpl = fetch): CredentialSource {
	// The token this source last handed out. A different usable token in the
	// store means a peer process rotated it, so fetch reuses that instead of
	// starting another refresh with the already-consumed refresh token.
	let lastLentIdToken: string | undefined;

	const credentialFor = (bundle: VibeOidcBundle): SourcedOAuthCredential => {
		lastLentIdToken = bundle.idToken;
		return {
			access: bundle.idToken,
			expires: bundle.idTokenExpiresAtMs,
			accountId: bundle.subject,
			...(bundle.email ? { email: bundle.email } : {}),
			...(bundle.tenant ? { orgId: bundle.tenant.organizationId, projectId: bundle.tenant.workspaceId } : {}),
		};
	};

	return {
		pollMs: 60_000,
		async list() {
			const bundle = await readOidcBundle();
			if (!bundle) return [];
			const entry: SourcedCredential = { key: SOURCE_KEY, credential: credentialFor(bundle) };
			return [entry];
		},
		async fetch(_key, signal) {
			const current = await readOidcBundle();
			if (!current) return null;
			if (current.idToken !== lastLentIdToken && isUsable(current)) return credentialFor(current);
			const refreshed = await refreshBundle(current, signal, fetchImpl);
			return credentialFor(refreshed);
		},
	};
}
