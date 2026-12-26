import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { OutboundMcpOAuthState } from "@tedix/auth/oauth-cimd-state";
import { assertAuthorizationResponseIss } from "@tedix/auth/oauth-iss";
import { settleOutboundMcpOAuth } from "./oauth-cimd-callback";

const state: OutboundMcpOAuthState = {
	v: 1,
	appId: "provider",
	organizationId: "00000000-0000-4000-8000-000000000001",
	tenantId: "org_tedix",
	grantedBy: "user_1",
	expectedIssuer: "https://auth.example.com",
	issSupported: true,
	tokenUrl: "https://auth.example.com/token",
	resource: "https://mcp.example.com/mcp",
	redirectUrl: "https://os.tedix.dev/oauth/callback",
	codeVerifier: "v".repeat(43),
	scopes: ["mcp:tools"],
	exp: 2_000_000_000,
};

function dependencies() {
	return {
		openState: vi.fn().mockResolvedValue(state),
		validateIssuer: assertAuthorizationResponseIss,
		exchangeCode: vi.fn().mockResolvedValue({
			accessToken: "access-secret",
			refreshToken: "refresh-secret",
			accessTokenType: "Bearer",
			scopes: ["mcp:tools"],
		}),
		uploadToken: vi.fn(),
		insertAudit: vi.fn(),
		updateShared: vi.fn(),
		updatePersonal: vi.fn(),
	};
}

const env = {
	SECRETS_MASTER_KEY: "secret",
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "management",
	DESCOPE_BASE_URL: "https://descope.example.com",
};

const grant = { state: "sealed", code: "code", iss: state.expectedIssuer };
const initiator = {
	userId: state.grantedBy,
	organizationId: state.organizationId,
};

function settle(
	deps: ReturnType<typeof dependencies>,
	input: Parameters<typeof settleOutboundMcpOAuth>[0] = grant,
	caller = initiator,
) {
	return settleOutboundMcpOAuth(input, caller, env, {} as never, deps);
}

describe("outbound MCP CIMD settlement", () => {
	afterEach(() => vi.restoreAllMocks());

	it("exchanges the code and stores the grant in the tenant vault", async () => {
		const deps = dependencies();
		const result = await settle(deps);

		expect(deps.exchangeCode).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "code",
				codeVerifier: state.codeVerifier,
				resource: state.resource,
			}),
		);
		expect(deps.uploadToken).toHaveBeenCalledWith(
			env,
			expect.objectContaining({
				tenantId: "org_tedix",
				accessToken: "access-secret",
				grantedBy: "user_1",
				scopes: ["mcp:tools"],
			}),
		);
		expect(result).toEqual({ status: "success", provider: state.appId });
	});

	it("settles a personal grant into the user's own vault", async () => {
		const deps = dependencies();
		deps.openState.mockResolvedValue({ ...state, userId: "user_1" });
		const result = await settle(deps);

		const upload = deps.uploadToken.mock.calls[0]![1];
		expect(upload).toMatchObject({ userId: "user_1", grantedBy: "user_1" });
		expect(upload).not.toHaveProperty("tenantId");
		expect(deps.updatePersonal).toHaveBeenCalledWith({}, "user_1", {
			connected: [state.appId],
		});
		expect(deps.updateShared).not.toHaveBeenCalled();
		expect(deps.insertAudit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				metadata: expect.objectContaining({ tokenScope: "user" }),
			}),
		);
		expect(result.status).toBe("success");
	});

	it("never exchanges a code after issuer validation rejects", async () => {
		const deps = dependencies();
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await settle(deps, {
			...grant,
			iss: "https://evil.example.com/oauth-query-secret",
		});
		expect(deps.exchangeCode).not.toHaveBeenCalled();
		expect(deps.uploadToken).not.toHaveBeenCalled();
		expect(deps.insertAudit).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				action: "connection.oauth_cimd_failed",
				metadata: { stage: "issuer_validation" },
			}),
		);
		expect(result).toMatchObject({
			status: "error",
			reason: "issuer_validation_failed",
		});
		expect(logged).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "issuer_validation",
				issuerReason: "iss_mismatch",
			}),
		);
		expect(JSON.stringify(logged.mock.calls)).not.toContain(
			"oauth-query-secret",
		);
		expect(JSON.stringify(logged.mock.calls)).not.toContain("provider");
	});

	it("returns consent denied when writing the denial audit fails", async () => {
		const deps = dependencies();
		deps.insertAudit.mockRejectedValue(new Error("audit unavailable"));
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		const result = await settle(deps, {
			state: "sealed",
			iss: state.expectedIssuer,
			error: "access_denied",
		});

		expect(result).toEqual({
			status: "error",
			provider: state.appId,
			reason: "consent_denied",
		});
		expect(deps.insertAudit).toHaveBeenCalledExactlyOnceWith(
			{},
			expect.objectContaining({ action: "connection.oauth_cimd_denied" }),
		);
		expect(logged).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				stage: "failure_audit",
				exception: { type: "Error" },
			}),
		);
	});

	it("records token exchange failures without attempting a vault upload", async () => {
		const deps = dependencies();
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		deps.exchangeCode.mockRejectedValue(
			new Error("access-secret", { cause: new TypeError("refresh-secret") }),
		);
		deps.insertAudit.mockRejectedValue(new Error("audit-secret"));
		const result = await settle(deps);

		expect(deps.uploadToken).not.toHaveBeenCalled();
		expect(deps.insertAudit).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				action: "connection.oauth_cimd_failed",
				metadata: { stage: "token_exchange" },
			}),
		);
		expect(result).toMatchObject({
			status: "error",
			reason: "token_exchange_failed",
		});
		expect(logged).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "token_exchange",
				exception: { type: "Error", cause: { type: "TypeError" } },
			}),
		);
		expect(logged).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "failure_audit",
				exception: { type: "Error" },
			}),
		);
		expect(JSON.stringify(logged.mock.calls)).not.toMatch(
			/access-secret|refresh-secret|audit-secret|provider/,
		);
	});

	it("rejects state that cannot be authenticated", async () => {
		const deps = dependencies();
		deps.openState.mockRejectedValue(new Error("tampered"));
		const result = await settle(deps, { ...grant, state: "tampered" });
		expect(result).toEqual({ status: "rejected", reason: "state_invalid" });
		expect(deps.exchangeCode).not.toHaveBeenCalled();
	});

	it.each([
		[
			"another person",
			{ userId: "user_2", organizationId: state.organizationId },
		],
		[
			"another organization",
			{
				userId: "user_1",
				organizationId: "00000000-0000-4000-8000-000000000002",
			},
		],
	])("stores nothing when %s finishes the consent", async (_label, caller) => {
		const deps = dependencies();
		const result = await settle(deps, grant, caller);

		expect(result).toEqual({
			status: "rejected",
			reason: "initiator_mismatch",
		});
		expect(deps.exchangeCode).not.toHaveBeenCalled();
		expect(deps.uploadToken).not.toHaveBeenCalled();
		expect(deps.insertAudit).not.toHaveBeenCalled();
	});
});
