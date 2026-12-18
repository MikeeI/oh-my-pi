import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type FetchImpl, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mistralVibeOidcCredentialSource } from "../src/providers/mistral-vibe-oidc";
import { getProviderDefinition } from "../src/registry/registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";

const VIBE_HOME = process.env.VIBE_HOME;
const ISSUER = "https://auth.mistral.ai";
const CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
const AUDIENCE = "https://api.mistral.ai";
const ENTRY_KEY = "cli-oidc:v1:tokens";
const TENANT = { selection: "", organization_id: "org-1", workspace_id: "ws-1" };

let home: string;
let brokerTemp: TempDir | undefined;
let brokerStorage: AuthStorage | undefined;

afterEach(async () => {
	if (VIBE_HOME === undefined) delete process.env.VIBE_HOME;
	else process.env.VIBE_HOME = VIBE_HOME;
	if (home) await fs.rm(home, { recursive: true, force: true });
	brokerStorage?.close();
	brokerStorage = undefined;
	await brokerTemp?.remove();
	brokerTemp = undefined;
});

function jwt(claims: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}.sig`;
}

function idToken(subject: string, expSeconds: number, email = "vibe@example.test"): string {
	return jwt({ iss: ISSUER, aud: [CLIENT_ID], sub: subject, exp: expSeconds, iat: expSeconds - 900, email });
}

interface BundleInput {
	idToken: string;
	refreshToken?: string;
	expiresIn?: number;
}

function bundle({
	idToken: token,
	refreshToken = "ory_rt_old",
	expiresIn = 2700,
}: BundleInput): Record<string, unknown> {
	return {
		version: 1,
		issuer: ISSUER,
		client_id: CLIENT_ID,
		audience: AUDIENCE,
		subject: "sub-1",
		access_token: "access-old",
		refresh_token: refreshToken,
		id_token: token,
		expires_at: Date.now() / 1000 + expiresIn,
		nonce: "nonce-1",
		id_token_expires_at: JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).exp,
		tenant: TENANT,
		session_id: "session-1",
	};
}

async function openStore(input: BundleInput): Promise<{ dir: string; file: string; inner: Record<string, unknown> }> {
	home = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-oidc-test-"));
	process.env.VIBE_HOME = home;
	const file = path.join(home, "oidc_tokens.json");
	const inner = bundle(input);
	await fs.writeFile(file, JSON.stringify({ version: 1, entries: { [ENTRY_KEY]: JSON.stringify(inner) } }), {
		mode: 0o600,
	});
	return { dir: home, file, inner };
}

describe("mistral vibe OIDC credential source", () => {
	it("serves the stored ID token and writes a rotated refresh bundle back in place", async () => {
		const now = Math.floor(Date.now() / 1000);
		const expiredToken = idToken("sub-1", now + 10);
		const { file } = await openStore({ idToken: expiredToken, refreshToken: "ory_rt_old" });
		const freshToken = idToken("sub-1", now + 900);
		let requestBody = "";
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			expect(String(input)).toBe("https://auth.mistral.ai/oauth2/token");
			requestBody = String(init?.body);
			return Response.json({
				token_type: "Bearer",
				access_token: "access-new",
				id_token: freshToken,
				refresh_token: "ory_rt_new",
				expires_in: 2700,
			});
		}) as FetchImpl;
		const source = mistralVibeOidcCredentialSource(fetchImpl);

		const listed = await source.list();
		expect(listed).toHaveLength(1);
		expect(listed[0]?.credential.access).toBe(expiredToken);
		expect(listed[0]?.credential).toMatchObject({ orgId: "org-1", projectId: "ws-1" });

		const fetched = await source.fetch(listed[0]!.key);
		expect(fetched?.access).toBe(freshToken);
		expect(fetched?.expires).toBe((now + 900) * 1000);
		const form = new URLSearchParams(requestBody);
		expect(form.get("grant_type")).toBe("refresh_token");
		expect(form.get("refresh_token")).toBe("ory_rt_old");
		expect(form.get("client_id")).toBe(CLIENT_ID);
		expect(form.has("scope")).toBe(false);

		const stored = JSON.parse(await fs.readFile(file, "utf8"));
		const inner = JSON.parse(stored.entries[ENTRY_KEY]);
		expect(inner).toMatchObject({
			id_token: freshToken,
			access_token: "access-new",
			refresh_token: "ory_rt_new",
			id_token_expires_at: now + 900,
			tenant: TENANT,
			session_id: "session-1",
			nonce: "nonce-1",
		});
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
	});

	it("reuses a peer-rotated bundle instead of refreshing or overwriting it", async () => {
		const now = Math.floor(Date.now() / 1000);
		const { file } = await openStore({ idToken: idToken("sub-1", now - 1) });
		const source = mistralVibeOidcCredentialSource((() => {
			throw new Error("a peer's fresh token must not trigger a refresh");
		}) as FetchImpl);
		await source.list();
		const peerToken = idToken("sub-1", now + 900);
		await fs.writeFile(
			file,
			JSON.stringify({ version: 1, entries: { [ENTRY_KEY]: JSON.stringify(bundle({ idToken: peerToken })) } }),
		);
		const reused = await source.fetch("cli-oidc:v1");
		expect(reused?.access).toBe(peerToken);

		// A rotation that lands while our refresh is in flight wins the write-back too.
		const raceHome = await openStore({ idToken: idToken("sub-1", now - 1) });
		const racePeer = idToken("sub-1", now + 600);
		const refreshed = idToken("sub-1", now + 900);
		let calls = 0;
		const raceSource = mistralVibeOidcCredentialSource((async () => {
			calls++;
			const peer = bundle({ idToken: racePeer, refreshToken: "ory_rt_peer" });
			await fs.writeFile(
				raceHome.file,
				JSON.stringify({ version: 1, entries: { [ENTRY_KEY]: JSON.stringify(peer) } }),
			);
			return Response.json({
				access_token: "access-race",
				id_token: refreshed,
				refresh_token: "ory_rt_race",
				expires_in: 2700,
			});
		}) as FetchImpl);
		await raceSource.list();
		const winner = await raceSource.fetch("cli-oidc:v1");
		expect(calls).toBe(1);
		expect(winner?.access).toBe(racePeer);
		const stored = JSON.parse(await fs.readFile(raceHome.file, "utf8"));
		expect(JSON.parse(stored.entries[ENTRY_KEY]).id_token).toBe(racePeer);
	});

	it("refreshes a hosted lent login through its source even when the broker installs a refresh override", async () => {
		const now = Math.floor(Date.now() / 1000);
		const expiredToken = idToken("sub-1", now - 1);
		const freshToken = idToken("sub-1", now + 900);
		const { file } = await openStore({ idToken: expiredToken, refreshToken: "ory_rt_old" });
		const source = mistralVibeOidcCredentialSource((async () =>
			Response.json({
				access_token: "access-new",
				id_token: freshToken,
				refresh_token: "ory_rt_new",
				expires_in: 2700,
			})) as FetchImpl);
		brokerTemp = await TempDir.create("vibe-broker-oidc-");
		const store = await SqliteAuthCredentialStore.open(brokerTemp.join("agent.db"));
		brokerStorage = new AuthStorage(store, {
			refreshOAuthCredential: async () => {
				throw new Error("the broker override must not refresh a lent row");
			},
			refreshOAuthCredentialMints: true,
		});
		brokerStorage.credentials.setSource("mistral", source);
		await brokerStorage.credentials.revalidate();

		const lent = brokerStorage.credentials.snapshot().credentials.find(entry => entry.provider === "mistral");
		expect(lent?.credential).toMatchObject({ type: "oauth", access: expiredToken });
		const refreshed = await brokerStorage.oauth.refresh(lent!.id);
		expect(refreshed.credential).toMatchObject({ type: "oauth", access: freshToken });
		const stored = JSON.parse(await fs.readFile(file, "utf8"));
		expect(JSON.parse(stored.entries[ENTRY_KEY]).refresh_token).toBe("ory_rt_new");
	});

	it("refreshes the broker's lent login through the broker on a client that registers its own Vibe source", async () => {
		const now = Math.floor(Date.now() / 1000);
		const expiredToken = idToken("sub-1", now - 1);
		const freshToken = idToken("sub-1", now + 900);
		const { file } = await openStore({ idToken: expiredToken, refreshToken: "ory_rt_old" });
		brokerTemp = await TempDir.create("vibe-broker-client-");
		const store = await SqliteAuthCredentialStore.open(brokerTemp.join("agent.db"));
		brokerStorage = new AuthStorage(store);
		brokerStorage.credentials.setSource(
			"mistral",
			mistralVibeOidcCredentialSource((async () =>
				Response.json({
					access_token: "access-new",
					id_token: freshToken,
					refresh_token: "ory_rt_new",
					expires_in: 2700,
				})) as FetchImpl),
		);
		await brokerStorage.credentials.revalidate();
		const token = "vibe-broker-client-bearer";
		const handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: handle.url, token });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected broker snapshot");
		const remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
		});
		const clientStorage = new AuthStorage(remote);
		try {
			// The client machine has no Vibe store: its own source lends nothing.
			clientStorage.credentials.setSource("mistral", { list: async () => [], fetch: async () => null });
			await clientStorage.credentials.revalidate();
			const lent = clientStorage.credentials.list("mistral")[0];
			expect(lent?.credential).toMatchObject({ type: "oauth", access: expiredToken });

			const refreshed = await clientStorage.oauth.refresh(lent!.id);
			expect(refreshed.credential).toMatchObject({ type: "oauth", access: freshToken });
			const stored = JSON.parse(await fs.readFile(file, "utf8"));
			expect(JSON.parse(stored.entries[ENTRY_KEY]).refresh_token).toBe("ory_rt_new");
		} finally {
			clientStorage.close();
			await handle.close();
		}
	});

	it("reports a rejected refresh token as definitive without touching the store", async () => {
		const now = Math.floor(Date.now() / 1000);
		const { file } = await openStore({ idToken: idToken("sub-1", now - 1) });
		const before = await fs.readFile(file, "utf8");
		const source = mistralVibeOidcCredentialSource((async () =>
			Response.json({ error: "invalid_grant" }, { status: 400 })) as FetchImpl);
		const listed = await source.list();
		await expect(source.fetch(listed[0]!.key)).rejects.toMatchObject({
			kind: "token-refresh",
			definitive: true,
			provider: "mistral",
		});
		expect(await fs.readFile(file, "utf8")).toBe(before);
	});

	it("sends a lent login's tenant on a host without a Vibe store", async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-oidc-client-"));
		process.env.VIBE_HOME = home;
		const mistral = getProviderDefinition("mistral");
		if (!mistral?.getApiKey || !mistral.prepareRequest || !mistral.prepareModelDiscovery) {
			throw new Error("Mistral transport is not registered");
		}
		const lent = {
			access: "id-token",
			refresh: "",
			expires: Date.now() + 600_000,
			orgId: "org-1",
			projectId: "ws-1",
		};
		const apiKey = mistral.getApiKey(lent);
		// `omp token mistral` prints a structured key's `token` field.
		expect(JSON.parse(apiKey).token).toBe("id-token");
		const request = mistral.prepareRequest(buildModel(seedModels("mistral")[0]!), { apiKey });
		expect(request.options.apiKey).toBe("id-token");
		expect(request.options.headers).toMatchObject({
			"x-external-organization-id": "org-1",
			"x-external-workspace-id": "ws-1",
		});

		let discoveryHeaders: Headers | undefined;
		const discovery = mistral.prepareModelDiscovery({
			apiKey,
			fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
				discoveryHeaders = new Headers(init?.headers);
				return Response.json({ data: [] });
			}) as FetchImpl,
		});
		await discovery.fetch?.("https://api.mistral.ai/v1/models");
		expect(discovery.apiKey).toBe("id-token");
		expect(discoveryHeaders?.get("x-external-workspace-id")).toBe("ws-1");
	});
});
