import {
	hostStores,
	type AgentHostCredentialStore,
} from "./agent-host-credential-stores";
import {
	visitAgentHostGrants,
	type AgentHostGrant,
} from "./agent-host-grant-tokens";
import type { RemovableHost } from "./agent-host-remove";
import type { FetchLike } from "./home-client-options";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";

/** Server confirmation precedes local cleanup, so a failed revoke remains retryable. */
export async function revokeAgentHostGrants(
	host: RemovableHost,
	options: {
		env?: NodeJS.ProcessEnv;
		fetcher?: FetchLike;
		stores?: AgentHostCredentialStore[];
	} = {},
): Promise<number> {
	const stores =
		options.stores ?? (await hostStores(host, options.env ?? process.env));
	let count = 0;
	// Check all installations before ending any of them.
	const batches = stores.map((store) => {
		const found: AgentHostGrant[] = [];
		visitAgentHostGrants(store.read(), found, "revoke");
		return { store, found };
	});
	for (const { store, found } of batches) {
		if (!found.length) continue;
		for (const token of found) {
			const response = await (options.fetcher ?? fetch)(
				`${TEDIX_CONNECT_MCP_URL}/revoke`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(token),
					redirect: "error",
					signal: AbortSignal.timeout(30_000),
				},
			);
			if (
				!response.ok ||
				((await response.json()) as { revoked?: boolean }).revoked !== true
			)
				throw new Error(
					"Could not end the agent's Tedix sign-in on the server; its local connection was kept. Try Remove again.",
				);
			count++;
		}
		const fresh: AgentHostGrant[] = [];
		const cleaned = visitAgentHostGrants(store.read(), fresh, "clean");
		if (JSON.stringify(fresh) !== JSON.stringify(found))
			throw new Error(
				"The agent renewed its Tedix sign-in during removal; its local connection was kept. Try Remove again.",
			);
		store.write(cleaned);
	}
	return count;
}
