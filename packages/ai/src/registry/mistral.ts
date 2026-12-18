import {
	decodeVibeOidcApiKey,
	encodeVibeOidcApiKey,
	VIBE_ORGANIZATION_HEADER,
	VIBE_WORKSPACE_HEADER,
	type VibeOidcTenant,
} from "../providers/mistral-vibe-oidc";
import type { ProviderTransport } from "./build";

function tenantHeaders(tenant: VibeOidcTenant): Record<string, string> {
	return { [VIBE_ORGANIZATION_HEADER]: tenant.organizationId, [VIBE_WORKSPACE_HEADER]: tenant.workspaceId };
}

/**
 * A Vibe OIDC login's request key carries its tenant (see
 * `encodeVibeOidcApiKey`): completions and `GET /v1/models` refuse the ID token
 * without the tenant headers, so both unpack the key into bearer plus headers.
 * API keys pass through untouched.
 */
export const mistralTransport: ProviderTransport = {
	getApiKey: encodeVibeOidcApiKey,
	prepareRequest: (model, options) => {
		const oidc = decodeVibeOidcApiKey(options.apiKey);
		if (!oidc) return { model, options };
		return {
			model,
			options: { ...options, apiKey: oidc.token, headers: { ...options.headers, ...tenantHeaders(oidc.tenant) } },
		};
	},
	prepareModelDiscovery: config => {
		const oidc = decodeVibeOidcApiKey(config.apiKey);
		if (!oidc) return config;
		const fetchImpl = config.fetch ?? fetch;
		return {
			...config,
			apiKey: oidc.token,
			fetch: (input, init) => {
				const headers = new Headers(init?.headers);
				for (const [name, value] of Object.entries(tenantHeaders(oidc.tenant))) headers.set(name, value);
				return fetchImpl(input, { ...init, headers });
			},
		};
	},
};
