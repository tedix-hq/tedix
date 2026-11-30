import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";

export async function deleteAgentMemoryProfile(
	namespace: AgentMemoryNamespace,
	orgId: string,
	tediId: string,
): Promise<string> {
	const profile = agentMemoryProfileName(orgId, tediId);
	await namespace.deleteProfile(profile);
	return profile;
}

export async function handleAgentMemoryProfileDelete(
	request: Request,
	namespace: AgentMemoryNamespace | undefined,
	orgId: string,
	tediId: string,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!namespace) return new Response(null, { status: 204 });
	const profile = await deleteAgentMemoryProfile(namespace, orgId, tediId);
	return Response.json({ ok: true, profile });
}
