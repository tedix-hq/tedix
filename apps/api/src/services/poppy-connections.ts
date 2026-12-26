import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization-discovery";
import type { ConnectedPersonalAgent } from "@tedix/api-contract/schemas/poppy-agent";
import { listPersonalAgentGrants } from "@tedix/db/queries/personal-agent-sessions";
import type { DbQueryClient } from "@tedix/db/query-client";
import { poppyDirectSignInScopes } from "./poppy-issuer";

/** One entry per agent and organization, however often the person signed it in. */
export async function listConnectedPersonalAgents(
	db: DbQueryClient,
	userId: string,
): Promise<ConnectedPersonalAgent[]> {
	const grants = await listPersonalAgentGrants(db, { userId, now: Date.now() });
	const agents = new Map<
		string,
		Omit<ConnectedPersonalAgent, "permissions"> & { permissions: Set<string> }
	>();
	// Newest use first, so the first grant of an agent has its latest details.
	for (const grant of grants) {
		const { organizationId, clientId, scope, lastUsedAt } = grant;
		if (clientId === null || scope === null || lastUsedAt === null) continue;
		const key = JSON.stringify([organizationId, clientId]);
		let agent = agents.get(key);
		if (!agent) {
			const domain = new URL(clientId).hostname;
			agent = {
				organizationId,
				organizationName: grant.organizationName,
				clientId,
				clientName: grant.clientName ?? domain,
				domain,
				permissions: new Set(),
				lastUsedAt: new Date(lastUsedAt).toISOString(),
			};
			agents.set(key, agent);
		}
		const policy = PersonalAgentDiscoveryConfigSchema.safeParse(
			grant.organizationMetadata?.personalAgentProtocol,
		);
		const descriptions = policy.success
			? poppyDirectSignInScopes(policy.data).scopes
			: {};
		for (const name of scope.split(" "))
			agent.permissions.add(
				Object.hasOwn(descriptions, name) ? descriptions[name]! : name,
			);
	}
	return [...agents.values()].map((agent) => ({
		...agent,
		permissions: [...agent.permissions],
	}));
}
