import type { PersonalAgentVisitor } from "@tedix/api-contract/schemas/personal-agent-session";
import { checkSignedOutPersonalAgentSession } from "./personal-agent-session";
import { handlePersonalAgentInterfaces } from "./personal-agent-interfaces";
import { handlePersonalAgentConversations } from "./personal-agent-conversations";
import type { PoppyDoorTraffic } from "./poppy-door-traffic";
import { setPersonalAgentOperationRequest } from "./mcp/personal-agent-operations";
import { declaredPoppyExtensions } from "./poppy-extensions";

interface PoppyRouteInput {
	request: Request;
	appId: string;
	organizationId: string;
	env: CloudflareEnv;
	traffic: { door?: PoppyDoorTraffic };
}

export function dispatchPoppyInterface({
	request,
	url,
	appId,
	organizationId,
	env,
	traffic,
}: PoppyRouteInput & { url: URL }): Promise<Response> {
	const handler = url.pathname.startsWith("/mcp/poppy/conversations")
		? handlePersonalAgentConversations
		: handlePersonalAgentInterfaces;
	return handler({
		request,
		appId,
		organizationId,
		env,
		onVerifiedClientId: (clientId) => traffic.door?.identify(clientId),
	});
}

export async function verifyPoppyHostnameSession({
	request,
	appId,
	organizationId,
	env,
	traffic,
	hasPoppyAccessToken,
	ctx,
}: PoppyRouteInput & { hasPoppyAccessToken: boolean; ctx: object }) {
	let personalAgentSession: PersonalAgentVisitor | undefined;
	const sessionError = await checkSignedOutPersonalAgentSession({
		onVerified: (identity) => {
			personalAgentSession = identity;
		},
		onVerifiedClientId: (clientId) => traffic.door?.identify(clientId),
		onOperationTools: (tools, principal) =>
			setPersonalAgentOperationRequest(ctx, {
				organizationId,
				tools: new Set(tools),
				declared: declaredPoppyExtensions(request.headers).includes(
					"operations",
				),
				...(principal ? { principal } : {}),
			}),
		request,
		appId,
		organizationId,
		env,
	});
	if (sessionError) return sessionError;
	if (hasPoppyAccessToken) {
		const headers = new Headers(request.headers);
		headers.delete("Authorization");
		headers.delete("Poppy-Session");
		request = new Request(request, { headers, signal: request.signal });
	}
	return { request, personalAgentSession };
}
