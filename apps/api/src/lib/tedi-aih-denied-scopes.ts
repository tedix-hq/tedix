import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import type { AihEnv } from "@tedix/auth/aih-config";
import type { DbClient } from "@tedix/db/client";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { getDescopeMcpResourceId } from "./tedi-aih-scopes";

/**
 * The tedis whose AIH client on one of the organization's unified gateways
 * (`*-unified` apps) was issued without `scope`. A client may narrow a tedi
 * below its D1 profile and the gateway enforces the narrower set, so a tedi
 * returned here cannot call a tool that needs `scope` through that gateway. A
 * tedi with no client there is not returned. Throws when Descope fails.
 */
export async function tedisDeniedUnifiedGatewayScope(params: {
	env: AihEnv;
	db: DbClient;
	organizationId: string;
	scope: string;
}): Promise<Set<string>> {
	// The search returns every client on the gateway (17.5 MB, ~3 s on 24 Nov),
	// so a reply turn reuses an answer from the last few minutes.
	const key = JSON.stringify([params.organizationId, params.scope]);
	const cached = deniedScopeCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return new Set(cached.denied);
	const denied = await searchTedisDeniedUnifiedGatewayScope(params);
	deniedScopeCache.set(key, {
		denied: [...denied],
		expiresAt: Date.now() + DENIED_SCOPE_CACHE_MS,
	});
	return denied;
}

const DENIED_SCOPE_CACHE_MS = 5 * 60_000;
const deniedScopeCache = new Map<
	string,
	{ denied: string[]; expiresAt: number }
>();

/** Test hook: drop remembered denied-scope answers. */
export function forgetTedisDeniedUnifiedGatewayScope(): void {
	deniedScopeCache.clear();
}

async function searchTedisDeniedUnifiedGatewayScope(params: {
	env: AihEnv;
	db: DbClient;
	organizationId: string;
	scope: string;
}): Promise<Set<string>> {
	const serverIds = (
		await getAppsByOrganization(params.db, params.organizationId)
	)
		.filter((app) => app.slug.endsWith("-unified"))
		.map(getDescopeMcpResourceId)
		.filter((id): id is string => id !== null);
	const clients = (
		await Promise.all(
			serverIds.map((mcpServerId) =>
				searchDescopeMcpServerClients(
					params.env,
					{ mcpServerId },
					{ deadline: Date.now() + 12_000, timeoutMs: 10_000 },
				),
			),
		)
	).flat();
	const denied = new Set<string>();
	for (const client of clients) {
		const tediTag = client.tags?.find((tag) => tag.startsWith("tedi:"));
		if (tediTag && !hasScope(client.scopes ?? [], params.scope))
			denied.add(tediTag.slice("tedi:".length));
	}
	return denied;
}
