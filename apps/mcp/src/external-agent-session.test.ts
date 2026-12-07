import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { RpcCallError } from "@tedix/api-client/internal";
import { validateAuth } from "./auth-helpers";
import { handleExternalAgentSessionExchange } from "./external-agent-session";

const { callRpc } = vi.hoisted(() => ({ callRpc: vi.fn() }));

vi.mock("@tedix/api-client/internal", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@tedix/api-client/internal")>();
	return {
		...actual,
		callRpc,
		serviceBindingFetch: vi.fn(() => vi.fn()),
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

	it("authorizes the bearer and issues with an internal grant", async () => {
		const response = await handleExternalAgentSessionExchange(request(), {
			API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
		});

		expect(response.status).toBe(201);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(callRpc.mock.calls.map((call) => call[0])).toEqual([
			"externalAgentIdentity/authorizeWorkloadSession",
			"externalAgentIdentity/issueMcpCredential",
		]);
		expect(callRpc.mock.calls[0]?.[1]).toMatchObject({
			subjectToken: "m2m-token",
		});
		expect(callRpc.mock.calls[1]?.[2].headers).toMatchObject({
			"X-Tedix-Caller-Type": "mcp-edge-external-agent-workload-exchange",
			"X-Tedix-External-Agent-Workload-Grant": "internal-workload-grant",
		});
		expect(JSON.stringify(callRpc.mock.calls[1])).not.toContain("m2m-token");
	});

	it("forwards the full exact-capability profile to credential issuance", async () => {
		const scopes = Array.from(
			{ length: 31 },
			(_, index) => `mcp:domain_${index}.read`,
		);
		const response = await handleExternalAgentSessionExchange(
			request({}, scopes),
			{ API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher },
		);

		expect(response.status).toBe(201);
		expect(callRpc.mock.calls[1]?.[1]).toMatchObject({ scopes });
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

	it("preserves the bounded ended-session reason without exposing RPC detail", async () => {
		callRpc.mockReset();
		callRpc.mockRejectedValueOnce(
			new RpcCallError(
				"externalAgentIdentity/authorizeWorkloadSession",
				409,
				JSON.stringify({
					message: "External Agent-Session has ended and cannot be reopened",
					internal: "must-not-leak",
				}),
				"Conflict",
				undefined,
			),
		);

		const response = await handleExternalAgentSessionExchange(request(), {
			API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			error: "This Agent-Session has ended and cannot be reopened",
			code: "session_ended",
		});
	});

	it.each([
		["externalAgentIdentity/authorizeWorkloadSession", 401, true],
		["externalAgentIdentity/issueMcpCredential", 401, false],
		["externalAgentIdentity/authorizeWorkloadSession", 403, false],
	])(
		"classifies a workload subject mismatch (%s, %s)",
		async (path, status, classified) => {
			callRpc.mockReset();
			callRpc.mockRejectedValueOnce(
				new RpcCallError(
					path,
					status,
					JSON.stringify({
						message:
							"Workload identity subject does not match the bound principal",
						internal: "must-not-leak",
					}),
					"Unauthorized",
					undefined,
				),
			);
			const response = await handleExternalAgentSessionExchange(request(), {
				API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
			});
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual(
				classified
					? {
							error:
								"External-agent credential does not match the registered principal",
							code: "credential_binding_mismatch",
						}
					: { error: "Session exchange rejected" },
			);
		},
	);

	it("does not classify arbitrary forbidden details as a binding mismatch", async () => {
		callRpc.mockReset();
		callRpc.mockRejectedValueOnce(
			new RpcCallError(
				"externalAgentIdentity/authorizeWorkloadSession",
				403,
				JSON.stringify({
					message: "secret credential sk_private",
					internal: "private SQL",
				}),
				"Forbidden",
				undefined,
			),
		);
		const response = await handleExternalAgentSessionExchange(request(), {
			API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
		});
		expect(await response.json()).toEqual({
			error: "Session exchange rejected",
		});
	});

	it.each([
		["externalAgentIdentity/issueMcpCredential", 409, true],
		["externalAgentIdentity/authorizeWorkloadSession", 409, false],
		["externalAgentIdentity/issueMcpCredential", 403, false],
	])(
		"classifies only issuance lock contention (%s, %s)",
		async (path, status, busy) => {
			callRpc.mockReset();
			callRpc.mockRejectedValueOnce(
				new RpcCallError(
					path,
					status,
					JSON.stringify({
						message:
							"MCP credential issuance is already in progress for this session and resource",
						internal: "must-not-leak",
					}),
					"Conflict",
					undefined,
				),
			);
			const response = await handleExternalAgentSessionExchange(request(), {
				API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
			});
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual(
				busy
					? {
							error: "Credential issuance is busy; retry shortly",
							code: "credential_issuance_in_progress",
						}
					: { error: "Session exchange rejected" },
			);
		},
	);

	it("reports backend unavailability without replaying session or issuance mutations", async () => {
		callRpc.mockReset();
		callRpc.mockRejectedValueOnce(
			new RpcCallError(
				"externalAgentIdentity/authorizeWorkloadSession",
				503,
				"secret SQL",
				"Unavailable",
				undefined,
			),
		);
		const response = await handleExternalAgentSessionExchange(request(), {
			API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
		});
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "Session backend unavailable; retry shortly with the same session",
			code: "session_backend_unavailable",
		});
		expect(callRpc).toHaveBeenCalledTimes(1);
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

describe("stable external-agent exchange rejections", () => {
	it.each([
		[
			401,
			"enrollment_expired",
			"enrollment_expired",
			"The cloud agent enrollment has expired",
		],
		[
			409,
			"External-agent principal is suspended",
			"principal_inactive",
			"External-agent principal is not active",
		],
		[
			403,
			"principal_inactive",
			"principal_inactive",
			"External-agent principal is not active",
		],
		[
			429,
			"External-agent exchange rate limit exceeded",
			"exchange_rate_limited",
			"Session exchange rate limit exceeded; retry shortly",
		],
		[
			404,
			"External-agent principal not found",
			"principal_not_found",
			"External-agent principal not found",
		],
	])(
		"preserves status %s and public code %s",
		async (status, message, code, error) => {
			callRpc
				.mockReset()
				.mockRejectedValueOnce(
					new RpcCallError(
						"externalAgentIdentity/issueMcpCredential",
						status,
						JSON.stringify({ message, internal: "must-not-leak" }),
						"Rejected",
						undefined,
					),
				);
			const response = await handleExternalAgentSessionExchange(request(), {
				API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
			});
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual({ error, code });
		},
	);

	it.each([
		["externalAgentIdentity/authorizeWorkloadSession", 409, true],
		["externalAgentIdentity/issueMcpCredential", 409, false],
		["externalAgentIdentity/authorizeWorkloadSession", 401, false],
	])(
		"classifies only a consumed workload assertion (%s, %s)",
		async (path, status, classified) => {
			callRpc.mockReset();
			callRpc.mockRejectedValueOnce(
				new RpcCallError(
					path,
					status,
					JSON.stringify({
						message: "Workload assertion was already consumed",
						internal: "must-not-leak",
					}),
					"Conflict",
					undefined,
				),
			);
			const response = await handleExternalAgentSessionExchange(request(), {
				API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
			});
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual(
				classified
					? {
							error:
								"This workload assertion was already consumed; retry with a fresh assertion",
							code: "workload_assertion_consumed",
						}
					: { error: "Session exchange rejected" },
			);
		},
	);

	it("names a reused Agent-Session key bound to another harness or model tuple", async () => {
		// A native CLAUDE_CODE_SESSION_ID / Devin thread id replayed with other
		// --agent-harness-version or --model-id flags is the common local cause;
		// the client must learn that it is a tuple conflict, not a sign-in outage.
		callRpc.mockReset().mockRejectedValueOnce(
			new RpcCallError(
				"externalAgentIdentity/authorizeWorkloadSession",
				409,
				JSON.stringify({
					message:
						"External Agent-Session is already bound to a different principal, harness, or model tuple",
					internal: "must-not-leak",
				}),
				"Conflict",
				undefined,
			),
		);
		const response = await handleExternalAgentSessionExchange(request(), {
			API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
		});
		expect(response.status).toBe(409);
		const body = (await response.json()) as { error: string; code: string };
		expect(body.code).toBe("immutable_session_conflict");
		expect(body.error).toContain("already registered with a different");
		expect(body.error).not.toContain("must-not-leak");
	});
});
