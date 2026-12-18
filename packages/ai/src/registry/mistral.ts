import { readVibeOidcTenant, VIBE_ORGANIZATION_HEADER, VIBE_WORKSPACE_HEADER } from "../providers/mistral-vibe-oidc";
import type { ProviderTransport } from "./build";

/**
 * `GET /v1/models` refuses a Vibe OIDC ID token without the session's tenant
 * headers, exactly like the completion endpoint. Discovery sends the tenant
 * headers beside every request; API-key credentials simply carry extra
 * headers the endpoint ignores.
 */
export const mistralTransport: ProviderTransport = {
	prepareModelDiscovery: config => {
		const fetchImpl = config.fetch ?? fetch;
		return {
			...config,
			fetch: async (input, init) => {
				const tenant = await readVibeOidcTenant();
				if (!tenant) return fetchImpl(input, init);
				const headers = new Headers(init?.headers);
				headers.set(VIBE_ORGANIZATION_HEADER, tenant.organizationId);
				headers.set(VIBE_WORKSPACE_HEADER, tenant.workspaceId);
				return fetchImpl(input, { ...init, headers });
			},
		};
	},
};
