import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { validateAuth } from "./auth-helpers";
import {
	handleExternalAgentCredentialAudience,
	handleExternalAgentSessionExchange,
} from "./external-agent-session";

const { callRpc, serviceBindingFetch } = vi.hoisted(() => ({
	callRpc: vi.fn(),
	serviceBindingFetch: vi.fn((): unknown => vi.fn()),
}));

vi.mock("@tedix/api-client/internal", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@tedix/api-client/internal")>();
	return {
		...actual,
		callRpc,
		serviceBindingFetch,
	};
});

const ORG = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL = "33333333-3333-4333-8333-333333333333";
const SESSION = "44444444-4444-4444-8444-444444444444";

function sessionFixture() {
	return {
		id: SESSION,
		organizationId: ORG,
		principalId: PRINCIPAL,
		externalSessionKey: "codex:session",
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "openai",
		modelId: "gpt-5.6",
		modelVersion: "2026-08-06",
		identitySource: "explicit",
		status: "active",
		creditEligible: true,
		startedAt: "2026-08-06T00:00:00.000Z",
		lastSeenAt: "2026-08-06T00:00:00.000Z",
		endedAt: null,
		metadata: {},
	};
}

function request(
	headers: Record<string, string> = {},
	scopes: string[] = ["platform:admin"],
): Request {
	return new Request(
		"https://tedix-unified.mcp.tedix.dev/external-agents/session",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer m2m-token",
				...headers,
			},
			body: JSON.stringify({
				organizationId: ORG,
				principalId: PRINCIPAL,
				externalSessionKey: "codex:session",
				harness: "codex",
				harnessVersion: "1",
				modelProvider: "openai",
				modelId: "gpt-5.6",
				modelVersion: "2026-08-06",
				scopes,
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			}),
		},
	);
}

describe("external-agent session exchange", () => {
	beforeEach(() => {
		callRpc.mockReset();
		callRpc
			.mockResolvedValueOnce({
				session: sessionFixture(),
				grantToken: "internal-workload-grant",
			})
			.mockResolvedValueOnce({
				accessToken: "short-lived-token",
				clientRecordId: "client-record",
				expiresIn: 300,
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			});
	});

	it("answers 502 within the timeout when the API binding never responds", async () => {
		const actual = await vi.importActual<
			typeof import("@tedix/api-client/internal")
		>("@tedix/api-client/internal");
		callRpc.mockReset().mockImplementation(actual.callRpc);
		serviceBindingFetch.mockReturnValueOnce(() => new Promise(() => {}));
		vi.useFakeTimers();
		try {
			const pending = handleExternalAgentSessionExchange(request(), {
				API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
			});
			await vi.advanceTimersByTimeAsync(10_000);
			const response = await pending;
			expect(response.status).toBe(502);
			expect(await response.json()).toEqual({
				error: "Session exchange failed",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses an X-API-Key, alone or beside a bearer, and an unvalidated body", async () => {
		const alternates: Record<string, string>[] = [
			{ Authorization: "", "X-API-Key": "sk_bound_secret" },
			{ "X-API-Key": "sk_bound_secret" },
		];
		for (const headers of alternates) {
			const response = await handleExternalAgentSessionExchange(
				new Request("https://gateway/external-agents/session", {
					method: "POST",
					headers,
					body: "{}",
				}),
				{ API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher },
			);
			expect(response.status).toBe(401);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		}
		const withBearer = await handleExternalAgentSessionExchange(
			request({ "X-API-Key": "sk_bound_secret" }),
			{ API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher },
		);
		expect(withBearer.status).toBe(401);

		const invalid = await handleExternalAgentSessionExchange(
			new Request("https://gateway/external-agents/session", {
				method: "POST",
				headers: { Authorization: "Bearer m2m-token" },
				body: "{}",
			}),
			{ API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher },
		);
		expect(invalid.status).toBe(400);
		expect(callRpc).not.toHaveBeenCalled();
	});
	it("refuses an oversized body with 413 before parsing it", async () => {
		const parse = vi.spyOn(JSON, "parse");
		const response = await handleExternalAgentSessionExchange(
			new Request("https://gateway/external-agents/session", {
				method: "POST",
				headers: { Authorization: "Bearer m2m-token" },
				body: "x".repeat(MCP_REQUEST_BODY_MAX_BYTES + 1),
			}),
			{ API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher },
		);
		expect(response.status).toBe(413);
		expect(parse).not.toHaveBeenCalled();
		expect(callRpc).not.toHaveBeenCalled();
		parse.mockRestore();
	});
	it("continues to reject raw sk keys as /mcp identity", async () => {
		const result = await validateAuth(
			new Request("https://tedix-unified.mcp.tedix.dev/mcp", {
				headers: { Authorization: "Bearer sk_bound_secret" },
			}),
			{} as CloudflareEnv,
			{ hostname: "tedix-unified.mcp.tedix.dev" },
		);
		expect(result).toBeInstanceOf(Response);
		expect((result as Response).status).toBe(401);
	});
});

describe("external-agent credential audience exchange", () => {
	const connect = "https://connect.mcp.tedix.dev/mcp";
	function bearer(claims: Record<string, unknown>) {
		const part = (value: unknown) =>
			btoa(JSON.stringify(value)).replace(/=+$/, "");
		return `${part({ alg: "HS256" })}.${part(claims)}.signature`;
	}
	const session = bearer({
		iss: "tedix:token-exchange",
		sub: `external-agent-session:${SESSION}`,
		act: { sub: `external-agent:${PRINCIPAL}` },
		organizationId: ORG,
		scope: "mcp:work.read mcp:observe.read",
	});
	const call = (token: string) =>
		handleExternalAgentCredentialAudience(
			new Request("https://connect.mcp.tedix.dev/external-agents/credential", {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: JSON.stringify({ mcpServerUrl: connect }),
			}),
			{ API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher },
		);

	beforeEach(() => callRpc.mockReset());

	it("forwards the presented session bearer for the API to verify and returns the new credential", async () => {
		callRpc.mockResolvedValueOnce({
			accessToken: "connect-bearer",
			clientRecordId: "session:jti",
			expiresIn: 120,
			mcpServerUrl: connect,
		});
		const response = await call(session);
		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({
			accessToken: "connect-bearer",
			mcpServerUrl: connect,
		});
		expect(callRpc).toHaveBeenCalledWith(
			"externalAgentIdentity/issueMcpCredential",
			{
				organizationId: ORG,
				principalId: PRINCIPAL,
				sessionId: SESSION,
				scopes: ["mcp:work.read", "mcp:observe.read"],
				mcpServerUrl: connect,
			},
			expect.objectContaining({
				headers: expect.objectContaining({
					"X-Tedix-Caller-Type": "mcp-edge-external-agent-workload-exchange",
					"X-Tedix-External-Agent-Session-Bearer": session,
				}),
			}),
		);
	});
	it("refuses a bearer that is not an external-agent session credential", async () => {
		const response = await call(
			bearer({ iss: "tedix:token-exchange", sub: "user:someone" }),
		);
		expect(response.status).toBe(401);
		expect(callRpc).not.toHaveBeenCalled();
	});
});
