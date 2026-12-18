import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";

export interface AihM2mClientScopeContext {
	clientId?: string;
	clientRecordId: string;
	name?: string | null;
	/**
	 * Registered scopes, bounded to the current D1 capability profile when
	 * hydrating a tedi client with a live profile resolver.
	 */
	scopes: string[];
	tags: string[];
	/** The tedi id parsed from the client's `tedi:{id}` tag, if present. */
	tediId?: string;
	/** The uncached live D1 capability profile, when resolved. */
	tediProfileScopes?: string[];
	externalAgent?: {
		organizationId: string;
		principalId: string;
		sessionId: string;
	};
}

interface AihMcpClientRecord {
	id?: string;
	name?: string | null;
	clientId?: string | null;
	client_id?: string | null;
	scopes?: string[] | null;
	tags?: string[] | null;
}

export function getMcpClientId(client: AihMcpClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}

export function normalizeAihM2mClientScopeContext(
	client: AihMcpClientRecord,
): AihM2mClientScopeContext | null {
	if (!client.id) return null;
	const tags = [...new Set(client.tags ?? [])].filter(Boolean);
	const isTediClient = tags.some((tag) => tag.startsWith("tedi:"));
	const isCiReleaseSmokeClient = tags.includes("ci:release-smoke");
	const isExternalAgentClient = tags.includes("external-agent");
	const taggedUuid = (prefix: string): string | null => {
		const matches = tags
			.filter((tag) => tag.startsWith(prefix))
			.map((tag) => tag.slice(prefix.length));
		if (matches.length !== 1) return null;
		return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			matches[0]!,
		)
			? matches[0]!
			: null;
	};
	let externalAgent: AihM2mClientScopeContext["externalAgent"];
	if (isExternalAgentClient) {
		const organizationId = taggedUuid("external-agent-org:");
		const principalId = taggedUuid("external-agent-principal:");
		const sessionId = taggedUuid("external-agent-session:");
		if (!organizationId || !principalId || !sessionId || isTediClient)
			return null;
		externalAgent = { organizationId, principalId, sessionId };
	}
	if (!isTediClient && !isCiReleaseSmokeClient && !externalAgent) return null;
	const tediTag = tags.find((tag) => tag.startsWith("tedi:"));
	const tediId =
		isTediClient && tediTag ? tediTag.slice("tedi:".length) : undefined;
	return {
		clientRecordId: client.id,
		clientId: getMcpClientId(client) ?? undefined,
		name: client.name,
		scopes: [...new Set(client.scopes ?? [])].filter(Boolean),
		tags,
		tediId: tediId || undefined,
		externalAgent,
	};
}

export async function searchAihMcpServerClientsViaApi(
	env: CloudflareEnv,
	mcpServerId: string,
	clientId: string,
): Promise<AihMcpClientRecord[]> {
	const result = await callRpc<{ clients?: AihMcpClientRecord[] }>(
		"descopeAih/searchMcpClients",
		{ mcpServerId, clientId },
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "system",
				// The API intentionally keeps AIH client inventory behind the
				// platform-admin machine boundary. This trusted service binding is
				// the MCP edge's narrow delegation for that exact lookup.
				"X-Tedix-Tedi-Scopes": "platform:admin",
			},
		},
	);
	return result.clients ?? [];
}
