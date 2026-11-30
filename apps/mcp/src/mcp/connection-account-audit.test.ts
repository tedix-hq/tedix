import type { ToolConfig } from "@tedix/api-contract/schemas/tools";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ToolExecutionContext } from "./handler";
import { executeExternalTransport } from "./handler-external-transport";

const { writeAudit } = vi.hoisted(() => ({ writeAudit: vi.fn() }));
vi.mock("../lib/api-client", () => ({
	getApiClient: () => ({ audit: { createEvent: writeAudit } }),
}));

afterEach(() => {
	vi.unstubAllGlobals();
	writeAudit.mockReset();
});

it("correlates an observed provider response with verified consent and the actual hybrid credential", async () => {
	const config: ToolConfig = {
		transport: "external",
		method: "GET",
		baseUrl: "https://provider.example",
		endpoint: "read",
		auth: {
			type: "connection",
			connectionId: "provider",
			credentialScope: "hybrid",
		},
	};
	const context = {
		appId: "app",
		app: { organizationId: "bound-org" },
		env: { ENVIRONMENT: "test" },
		toolId: "get_example",
		traceId: "trace",
		requestId: "request",
		executionId: "execution",
		callerIdentity: {
			authType: "oauth",
			userId: "caller",
			clientId: "client",
			humanMcpConsentRevision: "revision",
			humanMcpConsentResourceId: "resource",
			ownerHostSessionId: "session",
			ownerHostPrincipalId: "agent",
		},
		config,
	} as ToolExecutionContext<ToolConfig>;
	const provider = vi.fn(async () => {
		expect(writeAudit).not.toHaveBeenCalled();
		return Response.json({ content: "private response" });
	});
	vi.stubGlobal("fetch", provider);
	const result = await executeExternalTransport(
		{ private: "private argument" },
		context,
		config,
		"read",
		{
			fetchOrgConnectionToken: vi.fn(),
			fetchConnectionToken: vi.fn(async () => ({
				token: "private credential",
				selectedCredential: {
					scope: "user" as const,
					organizationId: "bound-org",
					providerId: "provider",
					userId: "owner",
				},
			})),
		},
	);
	expect(result.status).toBe(200);
	expect(provider).toHaveBeenCalledOnce();
	expect(writeAudit).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			organizationId: "bound-org",
			actorId: "caller",
			actorType: "user",
			action: "connection.account.used",
			resourceId: '["provider",null,"owner"]',
			metadata: expect.objectContaining({
				traceId: "trace",
				executionId: "execution",
				clientId: "client",
				consentRevision: "revision",
				consentResourceId: "resource",
				sessionId: "session",
				principalId: "agent",
				credentialOwnerClass: "personal",
				providerId: "provider",
				providerHost: "provider.example",
				providerStatus: 200,
			}),
		}),
	);
	expect(JSON.stringify(writeAudit.mock.calls)).not.toContain("private");
});
