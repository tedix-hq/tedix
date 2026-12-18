import { callRpc } from "@tedix/api-client/internal";
import { assertSignedPortableRouteCall } from "@tedix/auth/gateway-browser-token";
import type { EmbeddedCapabilityAdapter } from "@tedix/chat-transport/embedded-capability";
import { type EmbeddedClaims, embeddedApi } from "./embedded-api";
import { executeEmbeddedPortableTool } from "./embedded-portable-tool";
import { rankSignedPortableTools } from "./embedded-webmcp-discovery";
import type { ResolvedTedi } from "./isolate-health";

export function createEmbeddedToolOperations(
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	authenticate: (token: string) => Promise<{ claims: EmbeddedClaims }>,
): Pick<EmbeddedCapabilityAdapter, "callPortableTool" | "rankPortableTools"> {
	return {
		callPortableTool: async (token, input, signal) => {
			const { claims } = await authenticate(token);
			if (
				!claims.hostOrganizationId ||
				!claims.hostUserId ||
				!claims.hostTenantArgument ||
				!claims.hostTenantNamespace ||
				!claims.sessionKey ||
				!claims.portableWebMcpCallables?.includes(input.callable) ||
				!tedi.orgId
			) {
				throw new Error("Portable WebMCP authority is incomplete");
			}
			if (claims.portableRoute) {
				assertSignedPortableRouteCall(
					claims.portableRoute,
					input.callable,
					input.args,
				);
			}
			return executeEmbeddedPortableTool({
				embeddedSessionToken: claims.hostDelegation ? token : undefined,
				env,
				tediId: tedi.id,
				orgId: tedi.orgId,
				authority: {
					hostOrganizationId: claims.hostOrganizationId,
					hostUserId: claims.hostUserId,
					...(claims.hostUserLabel
						? { hostUserLabel: claims.hostUserLabel }
						: {}),
					...(claims.hostRole ? { hostRole: claims.hostRole } : {}),
					hostTenantArgument: claims.hostTenantArgument,
					hostTenantNamespace: claims.hostTenantNamespace,
					sessionKey: claims.sessionKey,
					allowedCallables: claims.portableWebMcpCallables,
				},
				callable: input.callable,
				args: input.args,
				signal,
			});
		},
		rankPortableTools: async (token, input, signal) => {
			const { claims } = await authenticate(token);
			if (
				!claims.providerInstallationId ||
				!claims.hostOrganizationId ||
				!claims.hostUserId ||
				!claims.sessionKey ||
				!claims.portableWebMcpCallables ||
				!tedi.orgId
			)
				throw new Error("Portable WebMCP authority is incomplete");
			if (signal.aborted) return { rankedIds: null, receipt: null };
			const signedCallables = claims.portableRoute
				? claims.portableWebMcpCallables.filter((name) =>
						Object.hasOwn(claims.portableRoute!.bindings, name),
					)
				: claims.portableWebMcpCallables;
			return rankSignedPortableTools({
				query: input.query,
				callables: input.callables,
				signedCallables,
				rank: (request) =>
					callRpc(
						"cognitiveRuntime/rankDiscovery",
						request,
						embeddedApi(env, tedi, claims, "apps:read"),
					),
			});
		},
	};
}
