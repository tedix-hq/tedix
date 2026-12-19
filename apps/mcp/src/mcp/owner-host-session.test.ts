import { describe, expect, it, vi } from "vite-plus/test";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import type { CallerIdentity } from "./caller-identity";
import {
	OwnerHostSessionError,
	resolveCodeModeOwnerHostSession,
	verifyOwnerHostSession,
} from "./owner-host-session";
import { credentialDelegationHeaders } from "./credential-identity";
import type { ToolExecutionContext } from "./handler-types";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";

const SESSION = "00000000-0000-4000-8000-000000000020";
const ORG = "00000000-0000-4000-8000-000000000001";
const HUMAN: CallerIdentity = {
	authType: "oauth",
	userId: "descope-owner",
	organizationId: ORG,
	scopes: ["mcp:work.write"],
};

function rpcResponse(status: number, body: unknown): Response {
	return Response.json(body, { status });
}

function apiService(handler: (request: Request) => Promise<Response>) {
	const requests: Request[] = [];
	return {
		requests,
		env: {
			API_SERVICE: {
				fetch: vi.fn(async (request: Request) => {
					requests.push(request);
					return handler(request);
				}),
			},
		} as unknown as Pick<CloudflareEnv, "API_SERVICE">,
	};
}

describe("Code Mode agentSessionId", () => {
	it("resolves a session in the second selected organization in one preflight", async () => {
		const secondOrg = "00000000-0000-4000-8000-000000000002";
		const api = apiService(async () =>
			rpcResponse(200, {
				json: {
					session: {
						id: SESSION,
						organizationId: secondOrg,
						status: "active",
						harness: "claude-desktop",
					},
				},
			}),
		);
		await expect(
			resolveCodeModeOwnerHostSession({
				agentSessionId: SESSION,
				caller: {
					...HUMAN,
					verifiedMultiOrgOrganizations: [
						{
							organizationId: ORG,
							descopeTenantId: "tenant-first",
							gatewaySlug: "first",
						},
						{
							organizationId: secondOrg,
							descopeTenantId: "tenant-second",
							gatewaySlug: "second",
						},
					],
				},
				bearerToken: "token",
				env: api.env,
				appOrganizationId: ORG,
			}),
		).resolves.toMatchObject({ sessionId: SESSION });
		expect(api.requests).toHaveLength(1);
		const [request] = api.requests;
		expect(request!.headers.has(OWNER_HOST_SESSION_HEADER)).toBe(false);
		expect(request!.headers.has("X-Tedix-Org-Id")).toBe(false);
		expect(await request!.json()).toMatchObject({
			json: { sessionId: SESSION, candidateOrganizationIds: [ORG, secondOrg] },
		});
	});

	it("fails the call for an invalid session instead of falling back", async () => {
		const api = apiService(async () =>
			rpcResponse(401, {
				json: {
					defined: false,
					code: "UNAUTHORIZED",
					message: "not yours",
				},
			}),
		);
		await expect(
			resolveCodeModeOwnerHostSession({
				agentSessionId: SESSION,
				caller: HUMAN,
				bearerToken: "token",
				env: api.env,
				appOrganizationId: ORG,
			}),
		).rejects.toThrow(
			new OwnerHostSessionError(
				"agentSessionId is not an active owner-host Agent-Session of the authenticated user. Start one with start_external_agent_session_for_host and pass its session id.",
			),
		);
	});

	it("returns a retryable error when the API never responds", async () => {
		const api = apiService(() => new Promise<Response>(() => {}));

		const verification = verifyOwnerHostSession({
			sessionId: SESSION,
			caller: HUMAN,
			bearerToken: "token",
			env: api.env,
			appOrganizationId: ORG,
		});
		await expect(verification).rejects.toBeInstanceOf(OwnerHostSessionError);
		await expect(verification).rejects.toThrow("retry shortly");
		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]?.signal.aborted).toBe(true);
	}, 7_000);

	it("marks an attributed owner-host OAuth call as personal-owner without promoting external agents", () => {
		const baseCtx = {
			appId: "app-1",
			toolId: "search_threads",
			config: { transport: "mcp" },
		} as unknown as ToolExecutionContext<ToolConfig>;
		expect(
			credentialDelegationHeaders({
				...baseCtx,
				callerIdentity: { ...HUMAN, ownerHostSessionId: SESSION },
			}),
		).toMatchObject({
			"X-Tedix-End-User-Id": "descope-owner",
			"X-Tedix-Caller-Type": "mcp-edge-personal-owner",
		});
		expect(
			credentialDelegationHeaders({
				...baseCtx,
				callerIdentity: {
					authType: "external_agent",
					userId: "descope-owner",
					externalAgentPrincipalId: "principal-1",
					externalAgentSessionId: "session-1",
					externalAgentClientRecordId: "client-1",
				},
			})["X-Tedix-Caller-Type"],
		).toBe("mcp-edge-external-agent");
	});
});
