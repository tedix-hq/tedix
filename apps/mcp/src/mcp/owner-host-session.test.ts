import { describe, expect, it, vi } from "vite-plus/test";
import type { CallerIdentity } from "./caller-identity";
import {
	OwnerHostSessionError,
	resolveCodeModeOwnerHostSession,
} from "./owner-host-session";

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
});
