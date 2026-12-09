import { exchangeToken } from "@tedix/auth/token-exchange";
import { TokenValidationError } from "@tedix/auth/jwt";
import { issueDelegatedMcpToken } from "@tedix/auth/delegated-mcp-token";
import {
	LOCAL_DEMO_TOKEN,
	LOCAL_DEMO_PROJECT_ID,
	LOCAL_DEMO_TENANT_ID,
} from "@tedix/auth/local-demo";
import {
	CAPABILITY_SCOPES,
	hasScope,
	resolveTediScopes,
} from "@tedix/mcp-shared/auth/scopes";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const validateTokenMock = vi.hoisted(() => vi.fn());

vi.mock("@tedix/auth/jwt", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tedix/auth/jwt")>();
	return { ...actual, validateToken: validateTokenMock };
});

import {
	auditM2mTokenAudience,
	classifyM2mTokenAudience,
	decideM2mAudiencePolicy,
	intersectScopes,
	extractRequiredScopes,
	humanMcpGrantFailureResponse,
	invalidateAihM2mClientScopeCache,
	isTrustedBrowserBridge,
	recordM2mTokenAudience,
	resolveAihM2mClientScopeContext,
	resolveAihM2mTediOrganizationId,
	resolveExternalAgentSessionAuth,
	resolveFreshExternalAgentAihAuthority,
	resolveHumanMcpSelection,
	resolveMcpExpectedAudience,
	shouldEnforceTenantMatchForOAuth,
	validateAuth,
	validateHumanMcpSelection,
} from "./auth-helpers";
import type { AppTool } from "./mcp/server-context";

const originalFetch = globalThis.fetch;

describe("multi-organization MCP consent", () => {
	const config = {
		audience: "https://connect.mcp.tedix.dev/mcp",
		mcpServerId: "test-mcp-server",
		multiOrganization: true,
	};
	const payload = {
		iss: "Ptest",
		iat: 1,
		exp: 2,
		aud: config.audience,
		azp: "test-client",
		sub: "user-1",
		dci: "consent-1",
		tedixConsentRevision: "00000000-0000-4000-8000-000000000001",
		token_type: "access_token",
		scope: "openid offline_access mcp:apps.read mcp:work.read",
		tedixSelectedOrganizations: ["org_tedix", "org_sample"],
	};

	it("bounds a wedged grant check and permits a fresh request afterward", async () => {
		vi.useFakeTimers();
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const fetch = vi.fn().mockImplementationOnce(() => {
			markStarted();
			return new Promise(() => {});
		});
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		try {
			const pending = resolveHumanMcpSelection(payload, env, config);
			await started;
			await vi.advanceTimersByTimeAsync(15_000);
			expect(await pending).toEqual({
				ok: false,
				unavailable: true,
				reason: "grant_check_failed",
			});
			fetch.mockResolvedValueOnce(
				Response.json({
					json: {
						allowed: false,
						reason: "selection_replaced",
						organizations: [],
					},
				}),
			);
			expect(await resolveHumanMcpSelection(payload, env, config)).toEqual({
				ok: false,
				unavailable: false,
				reason: "selection_replaced",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("requires signed revision, exact single selection and matching tenant for human resources", async () => {
		const fetch = vi.fn();
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		const singleConfig = { ...config, multiOrganization: false };
		for (const token of [
			{ ...payload, tedixConsentRevision: undefined },
			{ ...payload, dct: "org_tedix" },
			{ ...payload, tedixSelectedOrganizations: ["org_tedix"], dct: "other" },
		]) {
			expect(
				await validateHumanMcpSelection(token, env, singleConfig),
			).toBeNull();
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("retains Minimal profile/email authority for the live grant check", async () => {
		const fetch = vi.fn(async (request: Request) => {
			expect(await request.json()).toMatchObject({
				json: { tokenScopes: ["profile", "email"] },
			});
			return Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["profile", "email"],
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "org_tedix",
							gatewaySlug: "tedix",
						},
					],
				},
			});
		});
		const result = await resolveHumanMcpSelection(
			{
				...payload,
				scope: "openid profile email offline_access",
			},
			{ API_SERVICE: { fetch } } as unknown as CloudflareEnv,
			config,
		);
		expect(result).toMatchObject({ ok: true });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each(["Authorization", "X-API-Key"])(
		"checks revoked and unversioned human grants identically through %s",
		async (header) => {
			const fetch = vi
				.fn()
				.mockResolvedValue(
					Response.json({ json: { allowed: false, organizations: [] } }),
				);
			const dispatch = vi.fn();
			const env = {
				DESCOPE_PROJECT_ID: "Ptest",
				API_SERVICE: { fetch },
			} as unknown as CloudflareEnv;
			for (const human of [
				payload,
				{ ...payload, tedixConsentRevision: undefined },
			]) {
				const encoded = `eyJ.${btoa(JSON.stringify(human)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.sig`;
				validateTokenMock.mockResolvedValueOnce(human);
				const request = new Request(config.audience, {
					headers: {
						[header]:
							header === "Authorization" ? `Bearer ${encoded}` : encoded,
					},
				});
				const auth = await validateAuth(request, env, {
					expectedAudience: config.audience,
					mcpServerId: config.mcpServerId,
				});
				expect(auth).toMatchObject({ type: "oauth", userId: human.sub });
				if (auth && !(auth instanceof Response) && auth.type === "oauth") {
					const selection = await validateHumanMcpSelection(
						auth.payload,
						env,
						config,
					);
					expect(selection).toBeNull();
					if (selection) dispatch();
				}
			}
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(dispatch).not.toHaveBeenCalled();
		},
	);

	it("rechecks the exact selected organizations on the next request", async () => {
		const fetch = vi.fn(async (request: Request) => {
			const input = (await request.json()) as {
				json?: Record<string, unknown>;
			};
			expect(input.json).toMatchObject({
				mcpServerId: config.mcpServerId,
				clientId: "test-client",
				consentId: "consent-1",
				consentRevision: "00000000-0000-4000-8000-000000000001",
				selectedTenantIds: ["org_tedix", "org_sample"],
				tokenScopes: ["mcp:apps.read", "mcp:work.read"],
			});
			return Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["mcp:apps.read", "mcp:work.read"],
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "org_tedix",
							gatewaySlug: "tedix",
						},
						{
							organizationId: "id-2",
							descopeTenantId: "org_sample",
							gatewaySlug: "sample",
						},
					],
				},
			});
		});
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		await expect(
			validateHumanMcpSelection(
				{ ...payload, aud: [payload.azp, "Ptest", config.audience] },
				env,
				config,
			),
		).resolves.toMatchObject({
			organizations: [{ gatewaySlug: "tedix" }, { gatewaySlug: "sample" }],
		});
		fetch.mockResolvedValueOnce(
			Response.json({ json: { allowed: false, organizations: [] } }),
		);
		await expect(
			validateHumanMcpSelection(payload, env, config),
		).resolves.toBeNull();
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		[["org_sample"], true],
		[[], false],
		[["other"], false],
		[["org_tedix", "org_tedix"], false],
	] as const)(
		"accepts only a non-empty subset of the token's tenants %j",
		async (tenants, allowed) => {
			const fetch = vi.fn(async () =>
				Response.json({
					json: {
						allowed: true,
						effectiveScopes: ["mcp:apps.read"],
						organizations: tenants.map((descopeTenantId) => ({
							organizationId: `id-${descopeTenantId}`,
							descopeTenantId,
							gatewaySlug: descopeTenantId,
						})),
					},
				}),
			);
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			const selection = await validateHumanMcpSelection(payload, env, config);
			if (allowed) {
				expect(
					selection?.organizations.map((org) => org.descopeTenantId),
				).toEqual(tenants);
			} else {
				expect(selection).toBeNull();
			}
		},
	);

	it("keeps the API's denial reason and separates an unavailable check from an invalid grant", async () => {
		const fetch = vi.fn();
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		fetch.mockResolvedValueOnce(
			Response.json({
				json: {
					allowed: false,
					reason: "selection_replaced",
					organizations: [],
				},
			}),
		);
		const replaced = await resolveHumanMcpSelection(payload, env, config);
		expect(replaced).toEqual({
			ok: false,
			unavailable: false,
			reason: "selection_replaced",
		});
		const forbidden = humanMcpGrantFailureResponse(
			replaced as Extract<typeof replaced, { ok: false }>,
			"connect.mcp.tedix.dev",
		);
		expect(forbidden.status).toBe(403);
		expect(await forbidden.json()).toMatchObject({
			error: "human_mcp_grant_invalid",
			reason: "selection_replaced",
			message: expect.stringContaining("selection_replaced"),
		});

		const providerDown = () =>
			Response.json({
				json: {
					allowed: false,
					reason: "provider_unavailable",
					organizations: [],
				},
			});
		// A busy provider is reported at once, not retried.
		fetch.mockResolvedValueOnce(providerDown());
		const provider = await resolveHumanMcpSelection(payload, env, config);
		expect(provider).toEqual({
			ok: false,
			unavailable: true,
			reason: "provider_unavailable",
		});
		// The gateway cache holds the unavailable answer for five seconds.
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
		fetch
			.mockRejectedValueOnce(new Error("service binding down"))
			.mockRejectedValueOnce(new Error("service binding down"));
		const caught = await resolveHumanMcpSelection(payload, env, config);
		expect(caught).toEqual({
			ok: false,
			unavailable: true,
			reason: "grant_check_failed",
		});
		for (const result of [provider, caught]) {
			const response = humanMcpGrantFailureResponse(
				result as Extract<typeof result, { ok: false }>,
				"connect.mcp.tedix.dev",
			);
			expect(response.status).toBe(503);
			expect(response.headers.get("Retry-After")).toBe("5");
			expect(await response.json()).toMatchObject({
				error: "human_mcp_grant_unavailable",
				reason: (result as { reason: string }).reason,
			});
		}
		expect(
			await resolveHumanMcpSelection(
				{ ...payload, tedixConsentRevision: undefined },
				env,
				config,
			),
		).toEqual({
			ok: false,
			unavailable: false,
			reason: "token_claims_invalid",
		});
		expect(fetch).toHaveBeenCalledTimes(4);
	});

	describe("transient grant-check failures", () => {
		const allowed = () =>
			Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["mcp:apps.read", "mcp:work.read"],
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "org_tedix",
							gatewaySlug: "tedix",
						},
						{
							organizationId: "id-2",
							descopeTenantId: "org_sample",
							gatewaySlug: "sample",
						},
					],
				},
			});
		// A Worker 5xx (exception, D1 error) arrives without an oRPC error body.
		const apiUnavailable = () =>
			new Response("Fictional worker error", { status: 503 });
		const grantMetrics = (log: { mock: { calls: unknown[][] } }) =>
			log.mock.calls
				.map(([line]): { toolName?: string } | null => {
					try {
						return JSON.parse(String(line));
					} catch {
						return null;
					}
				})
				.filter((entry) => entry?.toolName === "human_mcp_grant");

		afterEach(() => {
			vi.restoreAllMocks();
			vi.useRealTimers();
		});

		it("retries a dropped service-binding fetch once and records the recovery", async () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			const fetch = vi
				.fn()
				.mockRejectedValueOnce(new Error("Network connection lost"))
				.mockResolvedValueOnce(allowed());
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			const result = await resolveHumanMcpSelection(payload, env, config);
			expect(result).toMatchObject({
				ok: true,
				selection: { effectiveScopes: ["mcp:apps.read", "mcp:work.read"] },
			});
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(grantMetrics(log)).toEqual([
				expect.objectContaining({
					eventType: "auth_validation",
					success: true,
					metadata: expect.objectContaining({
						grantOutcome: "allowed",
						attempts: 2,
					}),
				}),
			]);
		});

		it("does not retry when the API or provider is busy", async () => {
			vi.spyOn(console, "log").mockImplementation(() => {});
			const fetch = vi.fn(async () =>
				Response.json({
					json: {
						allowed: false,
						reason: "provider_unavailable",
						organizations: [],
					},
				}),
			);
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			expect(await resolveHumanMcpSelection(payload, env, config)).toEqual({
				ok: false,
				unavailable: true,
				reason: "provider_unavailable",
			});
			// A second caller within five seconds reuses the answer instead of D1.
			await resolveHumanMcpSelection(payload, env, config);
			expect(fetch).toHaveBeenCalledTimes(1);
		});

		it("reports grant_check_failed with its failure class without retrying a 503", async () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			const fetch = vi.fn(async () => apiUnavailable());
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			expect(await resolveHumanMcpSelection(payload, env, config)).toEqual({
				ok: false,
				unavailable: true,
				reason: "grant_check_failed",
			});
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(grantMetrics(log)).toEqual([
				expect.objectContaining({
					success: false,
					errorCode: "grant_check_failed",
					metadata: expect.objectContaining({
						grantOutcome: "grant_check_failed",
						attempts: 1,
						failureKind: "http_503",
					}),
				}),
			]);
		});

		it("does not retry a definite denial or a 4xx answer", async () => {
			vi.spyOn(console, "log").mockImplementation(() => {});
			const fetch = vi
				.fn()
				.mockResolvedValueOnce(
					Response.json({
						json: {
							allowed: false,
							reason: "selection_replaced",
							organizations: [],
						},
					}),
				)
				.mockResolvedValueOnce(
					new Response("Fictional forbidden", { status: 403 }),
				);
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			expect(
				await resolveHumanMcpSelection(payload, env, config),
			).toMatchObject({
				reason: "selection_replaced",
			});
			expect(
				await resolveHumanMcpSelection(payload, env, config),
			).toMatchObject({
				reason: "grant_check_failed",
			});
			expect(fetch).toHaveBeenCalledTimes(2);
		});

		it("does not retry once too little of the budget is left", async () => {
			vi.useFakeTimers();
			vi.spyOn(console, "log").mockImplementation(() => {});
			let markStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			const fetch = vi.fn(() => {
				markStarted();
				return new Promise<Response>((resolve) =>
					setTimeout(() => resolve(apiUnavailable()), 14_000),
				);
			});
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			const pending = resolveHumanMcpSelection(payload, env, config);
			await started;
			await vi.advanceTimersByTimeAsync(15_000);
			expect(await pending).toMatchObject({ reason: "grant_check_failed" });
			expect(fetch).toHaveBeenCalledTimes(1);
		});
	});

	it("rejects wrong audience, missing client, duplicate tenants before API access", async () => {
		const fetch = vi.fn();
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		for (const bad of [
			{ aud: [payload.azp, payload.iss] },
			{ aud: [config.audience, "Pother"] },
			{ aud: [config.audience, "https://another.example/mcp"] },
			{ aud: "https://another.mcp.tedix.dev/mcp" },
			{ azp: undefined },
			{ tedixConsentRevision: undefined },
			{ tedixSelectedOrganizations: ["org_tedix", "org_tedix"] },
		]) {
			await expect(
				validateHumanMcpSelection({ ...payload, ...bad }, env, config),
			).resolves.toBeNull();
		}
		expect(fetch).not.toHaveBeenCalled();
	});
	it("judges a re-sign-in token without Tedix claims against the person's existing grant", async () => {
		// The provider skipped the consent screen: neither Tedix claim is present.
		const {
			tedixConsentRevision: _revision,
			tedixSelectedOrganizations: _selected,
			...resignIn
		} = payload;
		const inheritedRevision = "00000000-0000-4000-8000-000000000002";
		const tedixOrg = {
			organizationId: "id-1",
			descopeTenantId: "org_tedix",
			gatewaySlug: "tedix",
		};
		const fetch = vi.fn(async (request: Request) => {
			expect(((await request.json()) as { json: unknown }).json).toEqual({
				descopeUserId: "user-1",
				inheritExistingGrant: true,
				mcpServerId: config.mcpServerId,
				clientId: "test-client",
				consentId: "consent-1",
				tokenScopes: ["mcp:apps.read", "mcp:work.read"],
				supportsConsentScopeCeiling: true,
			});
			return Response.json({
				json: {
					allowed: true,
					consentRevision: inheritedRevision,
					effectiveScopes: ["mcp:apps.read"],
					organizations: [tedixOrg],
				},
			});
		});
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		expect(await resolveHumanMcpSelection(resignIn, env, config)).toEqual({
			ok: true,
			selection: {
				consentRevision: inheritedRevision,
				organizations: [tedixOrg],
				effectiveScopes: ["mcp:apps.read"],
				allowedTools: null,
			},
		});
		// An allow that names no inherited revision is not trusted.
		fetch.mockResolvedValueOnce(
			Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["mcp:apps.read"],
					organizations: [tedixOrg],
				},
			}),
		);
		expect(await resolveHumanMcpSelection(resignIn, env, config)).toEqual({
			ok: false,
			unavailable: false,
			reason: "selection_mismatch",
		});
		// A single-organization resource still requires the token's own tenant.
		expect(
			await resolveHumanMcpSelection({ ...resignIn, dct: "org_sample" }, env, {
				...config,
				multiOrganization: false,
			}),
		).toMatchObject({ ok: false, reason: "selection_mismatch" });
		// No earlier sign-in to reuse is a stated refusal, not an OAuth loop.
		fetch.mockResolvedValueOnce(
			Response.json({
				json: { allowed: false, reason: "grant_missing", organizations: [] },
			}),
		);
		const missing = await resolveHumanMcpSelection(resignIn, env, config);
		expect(missing).toEqual({
			ok: false,
			unavailable: false,
			reason: "grant_missing",
		});
		const response = humanMcpGrantFailureResponse(
			missing as Extract<typeof missing, { ok: false }>,
			"connect.mcp.tedix.dev",
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			reason: "grant_missing",
			message: expect.stringContaining("no active earlier sign-in"),
		});
		// Only one of the two claims is a malformed token, never inheritance.
		await expect(
			validateHumanMcpSelection(
				{ ...resignIn, tedixSelectedOrganizations: ["org_tedix"] },
				env,
				config,
			),
		).resolves.toBeNull();
		expect(fetch).toHaveBeenCalledTimes(4);
	});
	it("passes explicitly granted platform authority to the live verifier and preserves exact organization selection", async () => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["mcp:apps.read", "platform:admin"],
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "org_tedix",
							gatewaySlug: "tedix",
						},
						{
							organizationId: "id-2",
							descopeTenantId: "org_sample",
							gatewaySlug: "sample",
						},
					],
				},
			}),
		);
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		const admin = { ...payload, scope: "mcp:apps.read platform:admin" };
		await expect(
			validateHumanMcpSelection(admin, env, config),
		).resolves.toMatchObject({
			organizations: [{ gatewaySlug: "tedix" }, { gatewaySlug: "sample" }],
		});
		const request = fetch.mock.calls[0]![0] as Request;
		expect(await request.json()).toMatchObject({
			json: {
				tokenScopes: ["mcp:apps.read", "platform:admin"],
				selectedTenantIds: payload.tedixSelectedOrganizations,
				consentRevision: payload.tedixConsentRevision,
			},
		});
		fetch.mockResolvedValueOnce(
			Response.json({ json: { allowed: false, organizations: [] } }),
		);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
		await expect(
			validateHumanMcpSelection(admin, env, config),
		).resolves.toBeNull();
		fetch.mockResolvedValueOnce(
			Response.json({
				json: {
					allowed: true,
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "other",
							gatewaySlug: "other",
						},
						{
							organizationId: "id-2",
							descopeTenantId: "org_sample",
							gatewaySlug: "sample",
						},
					],
				},
			}),
		);
		await expect(
			validateHumanMcpSelection(admin, env, config),
		).resolves.toBeNull();
	});
});

describe("human MCP consent scope ceiling", () => {
	it.each([
		[["mcp:work.read"], true],
		[["connections.admin"], false],
		[[], false],
		[undefined, false],
	])(
		"validates the verifier's effective scopes %j",
		async (effectiveScopes, allowed) => {
			const fetch = vi.fn(async (_request: Request) =>
				Response.json({
					json: {
						allowed: true,
						effectiveScopes,
						organizations: [
							{
								organizationId: "fixture-org",
								descopeTenantId: "fixture-tenant",
								gatewaySlug: "fixture",
							},
						],
					},
				}),
			);
			const result = await resolveHumanMcpSelection(
				{
					sub: "fixture-user",
					exp: 2000000000,
					iss: "fixture-issuer",
					azp: "fixture-client",
					dci: "fixture-consent",
					token_type: "access_token",
					aud: "https://fixture.example/mcp",
					tedixConsentRevision: "00000000-0000-4000-8000-000000000001",
					tedixSelectedOrganizations: ["fixture-tenant"],
					scope: "mcp:work.read platform:admin",
				},
				{ API_SERVICE: { fetch } } as unknown as CloudflareEnv,
				{
					audience: "https://fixture.example/mcp",
					mcpServerId: "fixture-server",
					multiOrganization: true,
				},
			);
			expect(result.ok).toBe(allowed);
			if (result.ok)
				expect(result.selection.effectiveScopes).toEqual(["mcp:work.read"]);
			const sent = await (fetch.mock.calls[0]![0] as Request).json();
			expect(sent).toMatchObject({
				json: { supportsConsentScopeCeiling: true },
			});
		},
	);
});

describe("native connected Notion call scope extraction", () => {
	const notion = {
		toolId: "notion-tedix__notion-update-page",
		writeCapability: "destructive",
		annotations: { destructiveHint: true },
		config: {
			auth: { type: "connection", connectionId: "notion" },
			_aggregateConnectionProviderId: "notion",
		},
	} as unknown as AppTool;
	const request = (body: unknown) =>
		new Request("https://notion_tedix.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	const call = (args: unknown) => ({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: notion.toolId, arguments: args },
	});

	it("keeps the default edge scope until a tenant rule is verified", async () => {
		expect(
			await extractRequiredScopes(
				request(
					call({
						page_id: "page",
						command: "insert_content",
						content: "New note",
					}),
				),
				undefined,
				[notion],
			),
		).toEqual(["connections.execute", "connections.admin"]);
		expect(
			await extractRequiredScopes(
				request(
					call({
						page_id: "page",
						command: "replace_content",
						new_str: "replacement",
					}),
				),
				undefined,
				[notion],
			),
		).toEqual(["connections.execute", "connections.admin"]);
	});

	it("unions a batch and fails closed on a malformed Notion argument entry", async () => {
		expect(
			await extractRequiredScopes(
				request([
					call({ page_id: "page", command: "insert_content", content: "x" }),
					call({
						page_id: "page",
						command: "update_content",
						allow_deleting_content: true,
					}),
				]),
				undefined,
				[notion],
			),
		).toEqual(["connections.execute", "connections.admin"]);
		expect(
			await extractRequiredScopes(request(call(null)), undefined, [notion]),
		).toEqual(["connections.execute", "connections.admin"]);
	});
});

describe("Home-delegated MCP bearer validation", () => {
	it("accepts only the exact signed resource audience without Descope hydration", async () => {
		const audience = "https://tedix-unified.mcp.tedix.dev/mcp";
		const secret = "test-shared-service-secret";
		const { token } = await issueDelegatedMcpToken({
			secret,
			audience,
			runId: "child-run",
			homeRunId: "home-run",
			workItemId: "work-item",
			tediId: "tedi-id",
			organizationId: "org-id",
			scopes: ["mcp:apps.read"],
		});
		const request = new Request(audience, {
			headers: { Authorization: `Bearer ${token}` },
		});
		const env = { PLATFORM_SERVICE_TOKEN: secret } as CloudflareEnv;
		expect(
			await validateAuth(request, env, { expectedAudience: audience }),
		).toMatchObject({
			type: "delegated-mcp",
			claims: {
				runId: "child-run",
				workItemId: "work-item",
				tediId: "tedi-id",
				organizationId: "org-id",
				scopes: ["mcp:apps.read"],
			},
		});
		const wrong = await validateAuth(request, env, {
			expectedAudience: "https://other.mcp.tedix.dev/mcp",
		});
		expect(wrong).toBeInstanceOf(Response);
		expect((wrong as Response).status).toBe(401);
		expect(validateTokenMock).not.toHaveBeenCalled();
	});
});

describe("local demo MCP identity", () => {
	const localEnv = {
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
	} as CloudflareEnv;
	const request = (
		url = "http://demo-unified.localhost:3000/mcp",
		token = LOCAL_DEMO_TOKEN,
	) => new Request(url, { headers: { Authorization: `Bearer ${token}` } });
	it("uses the ordinary local owner with granular capabilities", async () => {
		const result = await validateAuth(request(), localEnv);
		expect(result).toMatchObject({
			type: "oauth",
			localDemo: true,
			userId: "local-demo-owner",
			organizationId: LOCAL_DEMO_TENANT_ID,
			scopes: [...CAPABILITY_SCOPES],
		});
		expect(validateTokenMock).not.toHaveBeenCalled();
	});
	it("ignores forged acting-user and approved-responder claims on authenticated public ingress", async () => {
		const publicRequest = request();
		publicRequest.headers.set("X-Service-Binding", "true");
		publicRequest.headers.set("X-Tedix-Kernel", "true");
		publicRequest.headers.set("X-Tedix-Acting-User", "fictional-other-member");
		publicRequest.headers.set(
			"X-Tedix-Approved-Work-Responder",
			"fictional-other-member",
		);
		const result = await validateAuth(
			stripServiceBindingMarker(publicRequest),
			localEnv,
		);
		expect(result).toMatchObject({ type: "oauth", userId: "local-demo-owner" });
		expect(result).not.toHaveProperty("kernel");
		expect(result).not.toHaveProperty("approvedWorkResponderUserId");
	});
	it.each([
		{
			env: { ...localEnv, ENVIRONMENT: "production" },
			url: "http://localhost:3000/mcp",
			token: LOCAL_DEMO_TOKEN,
		},
		{
			env: { ...localEnv, DESCOPE_PROJECT_ID: "real-project" },
			url: "http://localhost:3000/mcp",
			token: LOCAL_DEMO_TOKEN,
		},
		{ env: localEnv, url: "https://example.com/mcp", token: LOCAL_DEMO_TOKEN },
		{
			env: localEnv,
			url: "http://localhost:3000/mcp",
			token: "wrong-demo-token",
		},
	])(
		"rejects a demo credential outside its exact local context: %j",
		async ({ env, url, token }) => {
			const result = await validateAuth(
				request(url, token),
				env as CloudflareEnv,
			);
			expect(result).toBeInstanceOf(Response);
			expect((result as Response).status).toBe(401);
		},
	);
	it("does not trust forwarded host or enable flags on an external URL", async () => {
		const req = request("https://example.com/mcp");
		req.headers.set("X-Tedix-Host", "demo-unified.localhost");
		const result = await validateAuth(req, {
			...localEnv,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		} as CloudflareEnv);
		expect(result).toBeInstanceOf(Response);
		expect((result as Response).status).toBe(401);
	});
	it("ignores forged tenant and scope headers from an external local client", async () => {
		const req = request();
		req.headers.set("CF-Connecting-IP", "127.0.0.1");
		req.headers.set("X-Service-Binding", "true");
		req.headers.set("X-Tedix-Org-Id", "other-org");
		req.headers.set("X-Tedix-Auth-Local-Demo", "true");
		req.headers.set("X-Tedix-Tedi-Scopes", "platform:admin *");
		const result = await validateAuth(stripServiceBindingMarker(req), localEnv);
		expect(result).toMatchObject({
			type: "oauth",
			organizationId: LOCAL_DEMO_TENANT_ID,
			scopes: [...CAPABILITY_SCOPES],
		});
	});
});

function envWithClients(clients: unknown[]) {
	const fetch = vi.fn(async (request: Request) => {
		expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe("platform:admin");
		return new Response(JSON.stringify({ json: { clients } }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	});
	return {
		DESCOPE_PROJECT_ID: `project-${crypto.randomUUID()}`,
		API_SERVICE: { fetch },
	} as unknown as CloudflareEnv & { API_SERVICE: { fetch: typeof fetch } };
}

afterEach(() => {
	Object.defineProperty(globalThis, "fetch", {
		value: originalFetch,
		configurable: true,
		writable: true,
	});
	vi.restoreAllMocks();
	validateTokenMock.mockReset();
});

describe("resolveAihM2mTediOrganizationId", () => {
	it("prefers the tedi's live D1 organization over the served app", () => {
		expect(
			resolveAihM2mTediOrganizationId({
				liveOrganizationId: "customer-org",
				servedAppOrganizationId: "app-org",
			}),
		).toBe("customer-org");
	});

	it("uses the served app organization only when live tedi resolution is unavailable", () => {
		expect(
			resolveAihM2mTediOrganizationId({
				liveOrganizationId: null,
				servedAppOrganizationId: "app-org",
			}),
		).toBe("app-org");
	});

	it("fails closed instead of accepting the M2M JWT tenant as customer authority", () => {
		expect(resolveAihM2mTediOrganizationId({})).toBeNull();
	});
});

describe("resolveMcpExpectedAudience", () => {
	it("uses the serving resource for ordinary app auth", () => {
		expect(
			resolveMcpExpectedAudience({
				hostname: "acme.mcp.tedix.dev",
				authMode: "authenticated",
				configuredAudience: "https://unrelated.example/mcp",
			}),
		).toBe("https://acme.mcp.tedix.dev/mcp");
	});

	it("uses the relationship-specific audience for proxy targets", () => {
		expect(
			resolveMcpExpectedAudience({
				hostname: "reference.mcp.tedix.dev",
				authMode: "proxy-target",
				configuredAudience: " https://customer.mcp.example/mcp ",
			}),
		).toBe("https://customer.mcp.example/mcp");
	});

	it("fails closed when a proxy target has no audience mapping", () => {
		expect(
			resolveMcpExpectedAudience({
				hostname: "reference.mcp.tedix.dev",
				authMode: "proxy-target",
			}),
		).toBeNull();
	});
});

describe("validateAuth audience enforcement", () => {
	const expectedAudience = "https://customer.mcp.example/mcp";
	const encodePayload = (payload: Record<string, unknown>) =>
		btoa(JSON.stringify(payload))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/, "");
	const request = new Request("https://reference.mcp.tedix.dev/mcp", {
		headers: { Authorization: "Bearer eyJ.test.token" },
	});
	const env = {
		DESCOPE_PROJECT_ID: "project-id",
	} as unknown as CloudflareEnv;

	it("passes the exact resource as the primary audience", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			iss: "https://api.descope.com/project-id",
			aud: expectedAudience,
			iat: 1,
			exp: 2,
		});

		await expect(
			validateAuth(request, env, { expectedAudience }),
		).resolves.toMatchObject({ type: "oauth", userId: "user-1" });
		expect(validateTokenMock).toHaveBeenCalledWith(
			"eyJ.test.token",
			expect.objectContaining({ audience: expectedAudience }),
		);
	});

	it("authenticates a CIMD client without fetching unused metadata", async () => {
		const clientId = "https://claude.ai/.well-known/oauth-client/test";
		const fetch = vi.fn(() => {
			throw new Error("Authentication must not fetch client metadata");
		});
		stubFetch(fetch as unknown as typeof globalThis.fetch);
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			dct: "org-1",
			client_id: clientId,
			scope: "mcp:apps.read",
			iss: "https://api.descope.com/project-id",
			aud: expectedAudience,
			iat: 1,
			exp: 2,
		});

		await expect(
			validateAuth(request, env, { expectedAudience }),
		).resolves.toMatchObject({
			type: "oauth",
			userId: "user-1",
			organizationId: "org-1",
			clientId,
			scopes: ["mcp:apps.read"],
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(validateTokenMock).toHaveBeenCalledWith(
			"eyJ.test.token",
			expect.objectContaining({ audience: expectedAudience }),
		);
	});

	it("rejects a token that the validator reports for an unrelated audience", async () => {
		validateTokenMock.mockRejectedValue(
			new TokenValidationError("Audience mismatch", "CLAIM_VALIDATION_FAILED"),
		);

		const result = await validateAuth(request, env, { expectedAudience });
		expect(result).toBeInstanceOf(Response);
		expect((result as Response).status).toBe(401);
	});

	it("does not apply an OAuth resource audience to access-key validation", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "access-key-subject",
			iss: "https://api.descope.com/project-id",
			aud: "project-id",
			iat: 1,
			exp: 2,
		});

		await expect(validateAuth(request, env)).resolves.toMatchObject({
			type: "oauth",
			userId: "access-key-subject",
		});
		expect(validateTokenMock).toHaveBeenCalledWith(
			"eyJ.test.token",
			expect.objectContaining({ audience: undefined }),
		);
	});

	it("revalidates a trusted browser bridge as its OAuth user", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			dct: "T-org-1",
			iss: "https://api.descope.com/project-id",
			aud: "project-id",
			iat: 1,
			exp: 2,
		});
		const bridgedRequest = new Request("https://reference.mcp.tedix.dev/mcp", {
			headers: {
				Authorization: "Bearer eyJ.browser.session",
				"X-Service-Binding": "true",
				"X-Tedix-Browser-Bridge": "true",
			},
		});

		await expect(validateAuth(bridgedRequest, env)).resolves.toMatchObject({
			type: "oauth",
			userId: "user-1",
			organizationId: "T-org-1",
		});
		expect(validateTokenMock).toHaveBeenCalledWith(
			"eyJ.browser.session",
			expect.objectContaining({ audience: undefined }),
		);
	});

	it("accepts only API-resolved capability scopes on a trusted browser bridge", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			dct: "T-org-1",
			iss: "https://api.descope.com/project-id",
			aud: "project-id",
			iat: 1,
			exp: 2,
		});
		const request = new Request("https://reference.mcp.tedix.dev/mcp", {
			headers: {
				Authorization: "Bearer eyJ.browser.session",
				"X-Service-Binding": "true",
				"X-Tedix-Browser-Bridge": "true",
				"X-Tedix-Browser-Scopes":
					"mcp:apps.read platform:admin mcp:* invented.scope",
			},
		});

		await expect(validateAuth(request, env)).resolves.toMatchObject({
			type: "oauth",
			userId: "user-1",
			scopes: ["mcp:apps.read"],
		});
	});

	it("ignores browser scope assertions on public ingress", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			dct: "T-org-1",
			iss: "https://api.descope.com/project-id",
			aud: "project-id",
			iat: 1,
			exp: 2,
		});
		const request = new Request("https://reference.mcp.tedix.dev/mcp", {
			headers: {
				Authorization: "Bearer eyJ.browser.session",
				"X-Service-Binding": "true",
				"X-Tedix-Browser-Bridge": "true",
				"X-Tedix-Browser-Scopes": "mcp:apps.read",
				"CF-Connecting-IP": "192.0.2.1",
			},
		});

		await expect(
			validateAuth(stripServiceBindingMarker(request), env),
		).resolves.toMatchObject({
			type: "oauth",
			scopes: undefined,
		});
	});

	it.each([
		{
			label: "verified platform browser session",
			roles: ["platform-admin"],
			trusted: true,
			claims: {},
			scopes: undefined,
		},
		{
			label: "ordinary tenant owner",
			roles: ["owner"],
			trusted: true,
			claims: {},
			scopes: undefined,
		},
		{
			label: "tenant admin",
			roles: ["admin"],
			trusted: true,
			claims: {},
			scopes: undefined,
		},
		{
			label: "public spoofed bridge",
			roles: ["platform-admin"],
			trusted: false,
			claims: {},
			scopes: undefined,
		},
		{
			label: "explicit restricted grant",
			roles: ["platform-admin"],
			trusted: true,
			claims: { scope: "mcp:apps.read" },
			scopes: ["mcp:apps.read"],
		},
		{
			label: "client credential",
			roles: ["platform-admin"],
			trusted: true,
			claims: { client_id: "client-1" },
			scopes: undefined,
		},
		{
			label: "authorized party credential",
			roles: ["platform-admin"],
			trusted: true,
			claims: { azp: "client-1" },
			scopes: undefined,
		},
		{
			label: "tedi credential",
			roles: ["platform-admin"],
			trusted: true,
			claims: { entityType: "tedi" },
			scopes: undefined,
		},
	])(
		"preserves browser authority: $label",
		async ({ roles, trusted, claims, scopes }) => {
			validateTokenMock.mockResolvedValue({
				sub: "user-1",
				dct: "T-org-1",
				iss: "https://api.descope.com/project-id",
				aud: "project-id",
				iat: 1,
				exp: 2,
				roles,
				...claims,
			});
			const headers = new Headers({
				Authorization: "Bearer eyJ.browser.session",
				"X-Service-Binding": "true",
				"X-Tedix-Browser-Bridge": "true",
			});
			const request = new Request("https://reference.mcp.tedix.dev/mcp", {
				headers,
			});
			await expect(
				validateAuth(
					trusted ? request : stripServiceBindingMarker(request),
					env,
				),
			).resolves.toMatchObject({
				type: "oauth",
				userId: "user-1",
				organizationId: "T-org-1",
				scopes,
			});
		},
	);

	it.each([
		{
			label: "same-server issuer",
			path: "v1/apps/agentic/project-id/server-id",
		},
		{
			label: "other-server issuer",
			path: "v1/apps/agentic/project-id/other-server",
		},
		{
			label: "federated token",
			path: "project-id",
			tedixWorkloadFederation: true,
		},
	])(
		"rejects a machine token with $label and no resource audience",
		async ({ path, tedixWorkloadFederation }) => {
			const payload = {
				iss: `https://api.descope.com/${path}`,
				sub: "TPAclientRecord",
				azp: "client-id",
				aud: ["client-id", "project-id"],
				tedixWorkloadFederation,
				iat: 1,
				exp: 2,
			};
			const token = `eyJ.${encodePayload(payload)}.sig`;
			validateTokenMock.mockRejectedValue(
				new TokenValidationError(
					"Audience mismatch",
					"CLAIM_VALIDATION_FAILED",
				),
			);

			const result = await validateAuth(
				new Request("https://reference.mcp.tedix.dev/mcp", {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
				{ expectedAudience, mcpServerId: "server-id" },
			);
			expect(result).toBeInstanceOf(Response);
			expect((result as Response).status).toBe(401);
			expect(validateTokenMock).toHaveBeenCalledWith(
				token,
				expect.objectContaining({ audience: expectedAudience }),
			);
		},
	);

	it.each([
		{
			outcome: "match",
			issuerShape: "current",
			iss: "https://api.descope.com/project-id",
			aud: [expectedAudience, "client-id"],
			validationAudience: undefined,
		},
		{
			outcome: "match",
			issuerShape: "legacy",
			iss: "https://api.descope.com/v1/apps/agentic/project-id/server-id",
			aud: expectedAudience,
			validationAudience: expectedAudience,
		},
		{
			outcome: "mismatch",
			issuerShape: "current",
			iss: "https://api.descope.com/project-id",
			aud: ["client-id", "project-id"],
			validationAudience: undefined,
		},
		{
			outcome: "missing",
			issuerShape: "current",
			iss: "https://api.descope.com/project-id",
			aud: undefined,
			validationAudience: undefined,
		},
	] as const)(
		"records a $outcome audience for a validated $issuerShape M2M token",
		async ({ outcome, issuerShape, iss, aud, validationAudience }) => {
			const payload = {
				iss,
				sub: "TPAclientRecord",
				azp: "client-id",
				...(aud ? { aud } : {}),
				iat: 1,
				exp: 2,
			};
			const token = `eyJ.${encodePayload(payload)}.sig`;
			validateTokenMock.mockResolvedValue(payload);

			const result = await validateAuth(
				new Request("https://reference.mcp.tedix.dev/mcp", {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
				{ expectedAudience, mcpServerId: "server-id" },
			);

			expect(result).toMatchObject({
				type: "oauth",
				userId: "TPAclientRecord",
				clientId: undefined,
				m2mAudience: { outcome, issuerShape },
			});
			expect(validateTokenMock).toHaveBeenCalledWith(
				token,
				expect.objectContaining({ audience: validationAudience }),
			);
		},
	);

	it("does not measure human tokens, which stay URL-audience-bound", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			iss: "https://api.descope.com/project-id",
			aud: expectedAudience,
			iat: 1,
			exp: 2,
		});

		const result = await validateAuth(request, env, {
			expectedAudience,
			mcpServerId: "server-id",
		});
		expect(result).toMatchObject({ type: "oauth", userId: "user-1" });
		expect(result).not.toHaveProperty("m2mAudience");
		expect(validateTokenMock).toHaveBeenCalledWith(
			"eyJ.test.token",
			expect.objectContaining({ audience: expectedAudience }),
		);
	});
});

describe("classifyM2mTokenAudience", () => {
	const resource = "https://acme.mcp.tedix.dev/mcp";

	it.each([
		{ aud: resource, outcome: "match" },
		{ aud: [resource, "client-id", "Pproject"], outcome: "match" },
		{ aud: ["client-id", "Pproject"], outcome: "mismatch" },
		{ aud: [resource, "https://other.mcp.tedix.dev/mcp"], outcome: "mismatch" },
		{ aud: "https://other.mcp.tedix.dev/mcp", outcome: "mismatch" },
		{ aud: undefined, outcome: "missing" },
		{ aud: "", outcome: "missing" },
		{ aud: [], outcome: "missing" },
	])("classifies $aud as $outcome", ({ aud, outcome }) => {
		expect(
			classifyM2mTokenAudience(
				{ aud, azp: "client-id", iss: "Pproject" },
				resource,
			),
		).toBe(outcome);
	});
});

describe("auditM2mTokenAudience", () => {
	const resource = "https://acme.mcp.tedix.dev/mcp";

	it.each([
		{ aud: "https://other.mcp.tedix.dev/mcp", reason: "other_tedix_server" },
		{
			aud: [resource, "https://other.mcp.tedix.dev/mcp"],
			reason: "other_tedix_server",
		},
		{
			aud: [resource, "https://elsewhere.example"],
			reason: "resource_with_extra",
		},
		{ aud: "https://acme.mcp.tedix.dev", reason: "same_host_variant" },
		{ aud: "https://acme.mcp.tedix.dev/mcp/", reason: "same_host_variant" },
		{ aud: ["client-id", "Pproject"], reason: "client_project_only" },
		{ aud: "client-id", reason: "client_project_only" },
		{ aud: "https://elsewhere.example/mcp", reason: "other" },
	])("names $aud as $reason", ({ aud, reason }) => {
		expect(
			auditM2mTokenAudience(
				{ aud, azp: "client-id", iss: "Pproject" },
				resource,
				"current",
			),
		).toEqual({
			outcome: "mismatch",
			issuerShape: "current",
			mismatchReason: reason,
		});
	});

	it.each([resource, undefined])("gives no reason for %s", (aud) => {
		expect(
			auditM2mTokenAudience(
				{ aud, azp: "client-id", iss: "Pproject" },
				resource,
				"legacy",
			),
		).not.toHaveProperty("mismatchReason");
	});
});

describe("recordM2mTokenAudience", () => {
	it("writes one bounded event without the token or audience values", () => {
		const writeDataPoint = vi.fn();
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const env = {
			ENVIRONMENT: "production",
			ANALYTICS: { writeDataPoint },
		} as unknown as CloudflareEnv;

		recordM2mTokenAudience(env, {
			audit: {
				outcome: "mismatch",
				issuerShape: "legacy",
				mismatchReason: "client_project_only",
			},
			payload: {
				azp: "client-id",
				sub: "TPAclientRecord",
				aud: ["client-id", "project-id"],
			},
			clientResolved: true,
			mcpServerId: "server-id",
			appId: "app-1",
			appSlug: "acme",
		});

		expect(writeDataPoint).toHaveBeenCalledTimes(1);
		const point = writeDataPoint.mock.calls[0]?.[0];
		expect(point.blobs[0]).toBe("auth_audience");
		expect(point.blobs[2]).toBe("acme");
		expect(point.blobs[5]).toBe("mismatch");
		expect(point.blobs[9]).toBe("m2m");
		expect(point.doubles[0]).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		const entry = JSON.parse(String(log.mock.calls[0]?.[0]));
		expect(entry).toMatchObject({
			eventType: "auth_audience",
			appSlug: "acme",
			clientId: "client-id",
			authType: "m2m",
			metadata: {
				audienceOutcome: "mismatch",
				mismatchReason: "client_project_only",
				issuerShape: "legacy",
				credentialMode: "aih-m2m",
				mcpServerId: "server-id",
			},
		});
		expect(JSON.stringify(entry)).not.toContain("project-id");
		expect(JSON.stringify(entry)).not.toContain("TPAclientRecord");
	});

	it("marks an unresolved client and a match as passing", () => {
		const writeDataPoint = vi.fn();
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		recordM2mTokenAudience(
			{ ANALYTICS: { writeDataPoint } } as unknown as CloudflareEnv,
			{
				audit: { outcome: "match", issuerShape: "current" },
				payload: { azp: "client-id" },
				clientResolved: false,
			},
		);
		const point = writeDataPoint.mock.calls[0]?.[0];
		expect(point.blobs[5]).toBe("");
		expect(point.doubles[0]).toBe(1);
		expect(JSON.parse(String(log.mock.calls[0]?.[0])).metadata).toEqual({
			audienceOutcome: "match",
			issuerShape: "current",
			credentialMode: "unresolved",
		});
	});

	it("names the policy decision the token ran under", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		recordM2mTokenAudience(
			{ ANALYTICS: { writeDataPoint: vi.fn() } } as unknown as CloudflareEnv,
			{
				audit: { outcome: "mismatch", issuerShape: "current" },
				payload: { azp: "client-id" },
				clientResolved: true,
				policy: { mode: "enforce", reject: true, revision: 4 },
			},
		);
		expect(JSON.parse(String(log.mock.calls[0]?.[0])).metadata).toMatchObject({
			policyMode: "enforce",
			policyRejected: true,
			policyRevision: 4,
		});
	});
});

describe("decideM2mAudiencePolicy", () => {
	const now = new Date("2026-11-01T00:00:00Z");
	const policy = {
		revision: 3,
		enforce: [
			{ clientId: "proven-client", verifiedAt: "2026-10-26T00:00:00Z" },
		],
		auditRetiresAt: "2026-12-01T00:00:00Z",
	};

	it("rejects an enforced client whose token does not name this server", () => {
		for (const outcome of ["mismatch", "missing"] as const)
			expect(
				decideM2mAudiencePolicy({
					policy,
					outcome,
					resolvedClientId: "proven-client",
					now,
				}),
			).toEqual({ mode: "enforce", reject: true, revision: 3 });
		expect(
			decideM2mAudiencePolicy({
				policy,
				outcome: "match",
				resolvedClientId: "proven-client",
				now,
			}),
		).toEqual({ mode: "enforce", reject: false, revision: 3 });
	});

	it.each(["match", "mismatch", "missing"] as const)(
		"applies resource-wide enforcement to %s audiences without a client allowlist",
		(outcome) => {
			for (const resolvedClientId of ["unlisted-client", undefined])
				expect(
					decideM2mAudiencePolicy({
						policy: { revision: 4, enforceAll: true },
						outcome,
						resolvedClientId,
						now,
					}),
				).toEqual({
					mode: "enforce",
					reject: outcome !== "match",
					revision: 4,
				});
		},
	);

	// Selective enforcement follows the server-resolved client, never the token: an
	// unresolved client is audited even when its token claims a listed id.
	it("audits unlisted and unresolved clients", () => {
		expect(
			decideM2mAudiencePolicy({
				policy,
				outcome: "mismatch",
				resolvedClientId: "other-client",
				now,
			}),
		).toEqual({ mode: "audit", reject: false, revision: 3 });
		expect(
			decideM2mAudiencePolicy({
				policy,
				outcome: "mismatch",
				resolvedClientId: undefined,
				now,
			}),
		).toEqual({ mode: "audit", reject: false, revision: 3 });
	});

	it("flags audit-only acceptance past its retirement date", () => {
		expect(
			decideM2mAudiencePolicy({
				policy,
				outcome: "missing",
				resolvedClientId: "other-client",
				now: new Date("2026-12-02T00:00:00Z"),
			}),
		).toEqual({
			mode: "audit",
			reject: false,
			revision: 3,
			auditRetired: true,
		});
	});

	it("never rejects on a missing or malformed policy", () => {
		for (const bad of [
			undefined,
			null,
			{},
			{ revision: 1, enforce: [{ clientId: "proven-client" }] },
			{ revision: 1, enforce: "proven-client" },
		])
			expect(
				decideM2mAudiencePolicy({
					policy: bad,
					outcome: "mismatch",
					resolvedClientId: "proven-client",
					now,
				}),
			).toEqual({ mode: "audit", reject: false });
	});
});

function stubFetch(fetch: typeof globalThis.fetch) {
	Object.defineProperty(globalThis, "fetch", {
		value: fetch,
		configurable: true,
		writable: true,
	});
}

describe("validateAuth service-binding kernel marker", () => {
	const env = {} as unknown as CloudflareEnv;

	it("carries kernel: true for service-binding callers sending X-Tedix-Kernel", async () => {
		const request = new Request("https://mcp.internal/mcp", {
			method: "POST",
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Kernel": "true",
				"X-Tedix-Acting-User": "user-123",
				"X-Tedix-Approved-Work-Responder": "approver-sub",
				"X-Tedix-Org-Id": "org-1",
				"X-Tedix-Tedi-Scopes": "mcp:messaging connections.execute",
			},
		});

		const result = await validateAuth(request, env);
		expect(result).toMatchObject({
			type: "service-binding",
			userId: "user-123",
			organizationId: "org-1",
			scopes: ["mcp:messaging", "connections.execute"],
			kernel: true,
			approvedWorkResponderUserId: "approver-sub",
		});
		// Acting user must not be conflated into tediId.
		expect(
			(result as { principal?: { tediId?: string } })?.principal?.tediId,
		).toBeUndefined();
	});

	it("leaves kernel unset for service-binding callers without the marker", async () => {
		const request = new Request("https://mcp.internal/mcp", {
			method: "POST",
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Acting-User": "user-123",
				"X-Tedix-Approved-Work-Responder": "approver-sub",
			},
		});

		const result = await validateAuth(request, env);
		expect(result).toMatchObject({ type: "service-binding", scopes: [] });
		expect((result as { kernel?: boolean })?.kernel).toBeUndefined();
		expect(
			(result as { approvedWorkResponderUserId?: string })
				?.approvedWorkResponderUserId,
		).toBeUndefined();
	});

	it("ignores the marker on non-service-binding requests (spoof attempt from outside)", async () => {
		const request = new Request("https://tedix.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				"X-Service-Binding": "true",
				"CF-Connecting-IP": "203.0.113.7",
				"X-Tedix-Kernel": "true",
				"X-Tedix-Acting-User": "user-123",
				"X-Tedix-Approved-Work-Responder": "approver-sub",
			},
		});

		// Public ingress strips the binding marker, so the service-binding
		// branch is not taken. No Authorization header → not authenticated at
		// all; the kernel marker is dead.
		const result = await validateAuth(stripServiceBindingMarker(request), env);
		expect(result).toBeNull();
	});
});

describe("isTrustedBrowserBridge", () => {
	it("accepts the marker only across a service binding", () => {
		expect(
			isTrustedBrowserBridge(
				new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Browser-Bridge": "true",
				}),
			),
		).toBe(true);
	});

	it("rejects a public spoof even when both headers are present", () => {
		expect(
			isTrustedBrowserBridge(
				stripServiceBindingMarker(
					new Request("https://mcp.tedix.dev/mcp", {
						headers: {
							"X-Service-Binding": "true",
							"X-Tedix-Browser-Bridge": "true",
							"CF-Connecting-IP": "203.0.113.7",
						},
					}),
				).headers,
			),
		).toBe(false);
	});
});

describe("shouldEnforceTenantMatchForOAuth", () => {
	it("enforces tenant matching for ordinary human OAuth tokens", () => {
		const headers = new Headers({ "x-tedix-auth-type": "oauth" });

		expect(shouldEnforceTenantMatchForOAuth(headers, {})).toBe(true);
	});

	it("does not tenant-match trusted AIH M2M clients without tenant claims", () => {
		const headers = new Headers({
			"x-tedix-auth-type": "oauth",
			"x-tedix-auth-credential-mode": "aih-m2m",
		});

		expect(shouldEnforceTenantMatchForOAuth(headers, {})).toBe(false);
	});

	it("does not tenant-match direct tedi JWT payloads", () => {
		const headers = new Headers({ "x-tedix-auth-type": "oauth" });

		expect(
			shouldEnforceTenantMatchForOAuth(headers, { entityType: "tedi" }),
		).toBe(false);
	});
});

// NOTE: This invalidates the in-process cache only. The service-binding call
// from apps/api reaches one MCP isolate; the 10-second TTL covers remaining isolates.
describe("invalidateAihM2mClientScopeCache", () => {
	it.each([true, false])(
		"bounds fresh cache entries including hits=%s",
		async (hits) => {
			invalidateAihM2mClientScopeCache();
			const clients = Array.from({ length: 101 }, (_, index) => ({
				id: `bounded-record-${index}`,
				clientId: `bounded-client-${index}`,
				scopes: ["mcp:apps.read"],
				tags: ["ci:release-smoke"],
			}));
			const env = envWithClients(hits ? clients : []);
			const resolve = (index: number) =>
				resolveAihM2mClientScopeContext(
					env,
					{ sub: clients[index]!.id, client_id: clients[index]!.clientId },
					"bounded-server",
				);
			for (let index = 0; index < clients.length; index++) {
				const result = await resolve(index);
				if (hits) expect(result?.scopes).toEqual(["mcp:apps.read"]);
				else expect(result).toBeNull();
			}
			expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(101);
			await resolve(100);
			expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(101);
			await resolve(0);
			expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(102);
			expect(invalidateAihM2mClientScopeCache()).toBe(100);
		},
	);

	it("clears matching entries by mcpServerId and forces re-hydration on next resolve", async () => {
		const env = envWithClients([
			{
				id: "client-inv-1",
				clientId: "inv-client-1",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:memory"],
				tags: ["tedi:tedi-inv", "app:tedix-unified"],
			},
		]);

		// Prime the cache
		const first = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-inv-1", client_id: "inv-client-1" },
			"server-inv",
		);
		expect(first?.clientRecordId).toBe("client-inv-1");
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);

		// Invalidate by mcpServerId
		const cleared = invalidateAihM2mClientScopeCache({
			mcpServerId: "server-inv",
		});
		expect(cleared).toBeGreaterThan(0);

		// Next resolve must re-hydrate (fetch called again, not a cache hit)
		const second = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-inv-1", client_id: "inv-client-1" },
			"server-inv",
		);
		expect(second?.clientRecordId).toBe("client-inv-1");
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(2);
	});

	it("skips the client lookup for a human consent token", async () => {
		const env = envWithClients([]);
		const context = await resolveAihM2mClientScopeContext(
			env,
			{
				sub: "user-1",
				azp: "https://os.example.test/.well-known/oauth-client/cli.json",
				dci: "consent-1",
				tedixConsentRevision: "revision-1",
			},
			"server-human",
		);
		expect(context).toBeNull();
		expect(env.API_SERVICE.fetch).not.toHaveBeenCalled();
	});

	it("does not affect entries for a different mcpServerId", async () => {
		const envA = envWithClients([
			{
				id: "client-a",
				clientId: "client-a",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:observe"],
				tags: ["tedi:tedi-a", "app:tedix-unified"],
			},
		]);
		const envB = envWithClients([
			{
				id: "client-b",
				clientId: "client-b",
				name: "tedi:cfo (M2M)",
				scopes: ["mcp:observe"],
				tags: ["tedi:tedi-b", "app:tedix-unified"],
			},
		]);

		await resolveAihM2mClientScopeContext(
			envA,
			{ sub: "client-a", client_id: "client-a" },
			"server-a",
		);
		await resolveAihM2mClientScopeContext(
			envB,
			{ sub: "client-b", client_id: "client-b" },
			"server-b",
		);

		// Invalidate only server-a
		const cleared = invalidateAihM2mClientScopeCache({
			mcpServerId: "server-a",
		});
		expect(cleared).toBeGreaterThan(0);

		// server-b should still be cached (no extra fetch)
		await resolveAihM2mClientScopeContext(
			envB,
			{ sub: "client-b", client_id: "client-b" },
			"server-b",
		);
		expect(envB.API_SERVICE.fetch).toHaveBeenCalledTimes(1);

		// server-a should re-hydrate
		await resolveAihM2mClientScopeContext(
			envA,
			{ sub: "client-a", client_id: "client-a" },
			"server-a",
		);
		expect(envA.API_SERVICE.fetch).toHaveBeenCalledTimes(2);
	});

	it("clear all entries when called without filter", async () => {
		const env = envWithClients([
			{
				id: "client-all-1",
				clientId: "client-all-1",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:observe"],
				tags: ["tedi:tedi-all", "app:tedix-unified"],
			},
		]);

		await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-all-1", client_id: "client-all-1" },
			"server-all",
		);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);

		invalidateAihM2mClientScopeCache();

		await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-all-1", client_id: "client-all-1" },
			"server-all",
		);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(2);
	});
});

describe("resolveAihM2mClientScopeContext", () => {
	it("shares one registration lookup across twenty concurrent calls", async () => {
		const env = envWithClients([
			{
				id: "burst-record",
				clientId: "burst-client",
				scopes: ["mcp:observe"],
				tags: ["ci:release-smoke"],
			},
		]);
		const results = await Promise.all(
			Array.from({ length: 20 }, () =>
				resolveAihM2mClientScopeContext(
					env,
					{ sub: "burst-record", azp: "burst-client" },
					"burst-server",
				),
			),
		);
		for (const result of results)
			expect(result?.scopes).toEqual(["mcp:observe"]);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledOnce();
	});

	it("does not classify an email-less human as a registered machine by azp alone", async () => {
		const env = envWithClients([
			{
				id: "TPAmachine",
				clientId: "machine-client",
				scopes: ["platform:admin"],
				tags: ["ci:release-smoke"],
			},
		]);
		expect(
			await resolveAihM2mClientScopeContext(
				env,
				{ sub: "human-user", azp: "machine-client" },
				"binding-server",
			),
		).toBeNull();
		expect(
			await resolveAihM2mClientScopeContext(
				env,
				{
					sub: "human-user",
					azp: "machine-client",
					email: "human@example.test",
				},
				"binding-server",
			),
		).toBeNull();
		expect(
			await resolveAihM2mClientScopeContext(
				env,
				{ sub: "TPAmachine", azp: "wrong-client" },
				"binding-server",
			),
		).toBeNull();
		expect(
			await resolveAihM2mClientScopeContext(
				env,
				{
					sub: "TPAmachine",
					azp: "machine-client",
					email: "machine@example.test",
				},
				"binding-server",
			),
		).toMatchObject({ clientRecordId: "TPAmachine" });
	});

	it("recognizes only a complete canonical external-agent tag tuple", async () => {
		const organizationId = "00000000-0000-4000-8000-000000000001";
		const principalId = "00000000-0000-4000-8000-000000000002";
		const sessionId = "00000000-0000-4000-8000-000000000003";
		const env = envWithClients([
			{
				id: "external-client-record",
				clientId: "external-client",
				scopes: ["platform:admin"],
				tags: [
					"external-agent",
					`external-agent-org:${organizationId}`,
					`external-agent-principal:${principalId}`,
					`external-agent-session:${sessionId}`,
				],
			},
		]);
		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "external-client-record", client_id: "external-client" },
			`external-server-${crypto.randomUUID()}`,
		);
		expect(result?.externalAgent).toEqual({
			organizationId,
			principalId,
			sessionId,
		});
		const request = env.API_SERVICE.fetch.mock.calls[0]?.[0] as Request;
		const body = (await request.json()) as {
			json?: { clientId?: string; mcpServerId?: string };
		};
		expect(body.json?.clientId).toBe("external-client");
		expect(body.json?.mcpServerId).toMatch(/^external-server-/);
	});

	it("rejects an external client that also claims tedi identity", async () => {
		const env = envWithClients([
			{
				id: "mixed-client-record",
				clientId: "mixed-client",
				scopes: ["platform:admin"],
				tags: [
					"external-agent",
					"external-agent-org:00000000-0000-4000-8000-000000000001",
					"external-agent-principal:00000000-0000-4000-8000-000000000002",
					"external-agent-session:00000000-0000-4000-8000-000000000003",
					"tedi:00000000-0000-4000-8000-000000000004",
				],
			},
		]);
		expect(
			await resolveAihM2mClientScopeContext(
				env,
				{ sub: "mixed-client-record", client_id: "mixed-client" },
				`mixed-server-${crypto.randomUUID()}`,
			),
		).toBeNull();
	});
	it("hydrates tedi AIH client scopes even when Descope emits a generic scope string", async () => {
		const env = envWithClients([
			{
				id: "client-record-1",
				clientId: "client-1",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:memory", "platform:admin"],
				tags: ["tedi:tedi-1", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-1", client_id: "client-1", scope: "profile email" },
			"server-1",
		);

		expect(result?.clientRecordId).toBe("client-record-1");
		expect(result?.scopes).toEqual(["mcp:memory", "platform:admin"]);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);
	});

	it("does not hydrate human OAuth tokens that include an email claim", async () => {
		const env = envWithClients([
			{
				id: "client-record-2",
				clientId: "client-2",
				scopes: ["platform:admin"],
				tags: ["tedi:tedi-2", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{
				client_id: "client-2",
				email: "ada@example.com",
				scope: "mcp:observe",
			},
			"server-2",
		);

		expect(result).toBeNull();
		expect(env.API_SERVICE.fetch).not.toHaveBeenCalled();
	});

	it("only trusts matched AIH clients tagged as tedis", async () => {
		const env = envWithClients([
			{
				id: "client-record-3",
				clientId: "client-3",
				name: "human-codex-client",
				scopes: ["platform:admin"],
				tags: ["app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-3", client_id: "client-3" },
			"server-3",
		);

		expect(result).toBeNull();
	});

	// Cache-poisoning regression: a transient search error or a create→search
	// propagation miss must not be cached as null for the full TTL, or valid
	// CLI-minted M2M credentials get rejected with tenant_mismatch.
	it("does not cache a transient search error (next call re-queries)", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response("upstream hiccup", { status: 503 }))
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						json: {
							clients: [
								{
									id: "client-record-err",
									clientId: "client-err",
									name: "tedi:cto (M2M)",
									scopes: ["mcp:observe"],
									tags: ["tedi:tedi-err", "app:tedix-unified"],
								},
							],
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);
		const env = {
			DESCOPE_PROJECT_ID: `project-${crypto.randomUUID()}`,
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv & { API_SERVICE: { fetch: typeof fetch } };

		await expect(
			resolveAihM2mClientScopeContext(
				env,
				{ sub: "client-record-err", client_id: "client-err" },
				"server-err",
			),
		).rejects.toThrow();

		// The error result must not be cached: the next call re-queries and wins.
		const second = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-err", client_id: "client-err" },
			"server-err",
		);
		expect(second?.clientRecordId).toBe("client-record-err");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("preserves machine identity lookup failure after ten-second cache expiry", async () => {
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const env = envWithClients([
			{
				id: "agent-record",
				clientId: "agent-client",
				scopes: ["mcp:work.write"],
				tags: [
					"external-agent",
					"external-agent-org:11111111-1111-4111-8111-111111111111",
					"external-agent-principal:22222222-2222-4222-8222-222222222222",
					"external-agent-session:33333333-3333-4333-8333-333333333333",
				],
			},
		]);
		const payload = { sub: "agent-record", azp: "agent-client" };
		const read = () =>
			resolveAihM2mClientScopeContext(env, payload, "agent-server");
		const active = await read();
		expect(active?.externalAgent?.sessionId).toBe(
			"33333333-3333-4333-8333-333333333333",
		);
		now += 9_999;
		expect(await read()).toEqual(active);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);
		now += 1;
		env.API_SERVICE.fetch.mockRejectedValueOnce(
			new Error("registration lookup unavailable"),
		);
		await expect(read()).rejects.toThrow("registration lookup unavailable");
		// No stale authority and no cached null: the next lookup must recover.
		expect(await read()).toEqual(active);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(3);
	});

	it("caches a genuine miss only briefly, re-querying after the short TTL", async () => {
		const env = envWithClients([]);
		const t0 = Date.now();

		const first = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "missing-record", client_id: "client-miss" },
			"server-miss",
		);
		expect(first).toBeNull();

		// Within the short TTL the miss is served from cache (no extra fetch).
		const second = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "missing-record", client_id: "client-miss" },
			"server-miss",
		);
		expect(second).toBeNull();
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);

		// Past the two-second miss TTL the client is looked up again (tolerates the
		// Descope create→search propagation race).
		vi.spyOn(Date, "now").mockReturnValue(t0 + 2_001);
		await resolveAihM2mClientScopeContext(
			env,
			{ sub: "missing-record", client_id: "client-miss" },
			"server-miss",
		);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(2);
	});

	it("keeps hits cached past the two-second miss TTL", async () => {
		const env = envWithClients([
			{
				id: "client-record-hit",
				clientId: "client-hit",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:observe"],
				tags: ["tedi:tedi-hit", "app:tedix-unified"],
			},
		]);
		const t0 = Date.now();

		const first = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-hit", client_id: "client-hit" },
			"server-hit",
		);
		expect(first?.clientRecordId).toBe("client-record-hit");

		vi.spyOn(Date, "now").mockReturnValue(t0 + 2_001);
		const second = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-hit", client_id: "client-hit" },
			"server-hit",
		);
		expect(second?.clientRecordId).toBe("client-record-hit");
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);
	});

	it("trusts one-run CI release-smoke AIH clients", async () => {
		const env = envWithClients([
			{
				id: "client-record-4",
				clientId: "client-4",
				name: "Tedix CI release smoke",
				scopes: ["platform:admin"],
				tags: ["ci:release-smoke", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-4", client_id: "client-4" },
			"server-4",
		);

		expect(result?.clientRecordId).toBe("client-record-4");
		expect(result?.scopes).toEqual(["platform:admin"]);
	});

	// Defense in depth (audit CC-2): a client-credentials token bypasses Descope
	// policies, so the registered client's baked scopes are its only Descope-side
	// boundary. If a capability DOWNGRADE has not yet propagated to the client
	// registration, the baked scopes are stale-broad. Bounding them to the live
	// D1 profile at request time ensures the resolved context can never advertise
	// more than the tedi's current profile.
	it("bounds a stale-broad tedi client's scopes to the live D1 profile", async () => {
		const env = envWithClients([
			{
				id: "client-record-dg",
				clientId: "client-dg",
				name: "tedi:cto (M2M)",
				// Baked at the old, broader profile (includes platform:admin/mcp:settings).
				scopes: ["mcp:memory", "mcp:settings", "platform:admin"],
				tags: ["tedi:tedi-dg", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-dg", client_id: "client-dg" },
			"server-dg",
			{
				// Live profile was downgraded to just mcp:memory.
				resolveTediProfileScopes: async (tediId) => {
					expect(tediId).toBe("tedi-dg");
					return ["mcp:memory"];
				},
			},
		);

		// Intersection: only the scope present in both survives.
		expect(result?.scopes).toEqual(["mcp:memory"]);
		expect(result?.tediId).toBe("tedi-dg");
		expect(result?.tediProfileScopes).toEqual(["mcp:memory"]);
	});

	it("is a no-op when the client scopes already equal the live profile", async () => {
		const env = envWithClients([
			{
				id: "client-record-eq",
				clientId: "client-eq",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:memory", "mcp:observe"],
				tags: ["tedi:tedi-eq", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-eq", client_id: "client-eq" },
			"server-eq",
			{
				resolveTediProfileScopes: async () => ["mcp:observe", "mcp:memory"],
			},
		);

		expect(result?.scopes).toEqual(["mcp:memory", "mcp:observe"]);
	});

	it("does not widen a server client's narrow grant from a broader live profile", async () => {
		const env = envWithClients([
			{
				id: "client-record-narrow",
				clientId: "client-narrow",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:memory"],
				tags: ["tedi:tedi-narrow", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-narrow", client_id: "client-narrow" },
			"server-narrow",
			{
				resolveTediProfileScopes: async () => ["mcp:memory", "mcp:settings"],
			},
		);

		expect(result?.scopes).toEqual(["mcp:memory"]);
	});

	it("drops baked scopes when the live profile cannot be resolved", async () => {
		const env = envWithClients([
			{
				id: "client-record-null",
				clientId: "client-null",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:memory", "platform:admin"],
				tags: ["tedi:tedi-null", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-null", client_id: "client-null" },
			"server-null",
			{
				// Unresolved live profile — registration scopes must not survive it.
				resolveTediProfileScopes: async () => [],
			},
		);

		expect(result?.scopes).toEqual([]);
		expect(result?.tediProfileScopes).toEqual([]);
	});

	it("applies the intersection at request time even when the client lookup is cache-served", async () => {
		const env = envWithClients([
			{
				id: "client-record-cache",
				clientId: "client-cache",
				name: "tedi:cto (M2M)",
				scopes: ["mcp:memory", "mcp:settings", "platform:admin"],
				tags: ["tedi:tedi-cache", "app:tedix-unified"],
			},
		]);

		// Prime the cache with a broad live profile.
		const first = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-cache", client_id: "client-cache" },
			"server-cache",
			{ resolveTediProfileScopes: async () => ["mcp:memory", "mcp:settings"] },
		);
		expect(first?.scopes).toEqual(["mcp:memory", "mcp:settings"]);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);

		// Profile downgraded. The client lookup is still cache-served (no extra
		// fetch), but the fresh profile is intersected at request time.
		const second = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-cache", client_id: "client-cache" },
			"server-cache",
			{ resolveTediProfileScopes: async () => ["mcp:memory"] },
		);
		expect(second?.scopes).toEqual(["mcp:memory"]);
		expect(env.API_SERVICE.fetch).toHaveBeenCalledTimes(1);
	});

	it("does not intersect a non-tedi (CI release-smoke) client", async () => {
		const env = envWithClients([
			{
				id: "client-record-ci",
				clientId: "client-ci",
				name: "Tedix CI release smoke",
				scopes: ["platform:admin"],
				tags: ["ci:release-smoke", "app:tedix-unified"],
			},
		]);

		let resolverCalled = false;
		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-ci", client_id: "client-ci" },
			"server-ci",
			{
				resolveTediProfileScopes: async () => {
					resolverCalled = true;
					return ["mcp:memory"];
				},
			},
		);

		// A CI client has no D1 capability profile; its registration is the sole
		// authority and must not be narrowed by a tedi-profile resolver.
		expect(result?.scopes).toEqual(["platform:admin"]);
		expect(result?.tediId).toBeUndefined();
		expect(resolverCalled).toBe(false);
	});

	// Cross-server isolation regression: an AIH M2M client is registered under
	// exactly one mcpServerId. A client registered under server A must not be
	// honored when its credential is presented against server B — the per-server
	// Descope search that backs the lookup never returns another server's client.
	it("rejects a client registered under a DIFFERENT mcpServerId (cross-server isolation)", async () => {
		const registeredServerId = "server-registered";
		const clientRecord = {
			id: "client-record-xserver",
			clientId: "client-xserver",
			name: "tedi:cto (M2M)",
			scopes: ["platform:admin"],
			tags: ["tedi:tedi-xserver", "app:tedix-unified"],
		};
		// The mock models Descope's per-server search: it only returns the client
		// when the searched mcpServerId is the one the client was registered under.
		const fetch = vi.fn(async (request: Request) => {
			const body = await request.clone().text();
			const clients = body.includes(registeredServerId) ? [clientRecord] : [];
			return new Response(JSON.stringify({ json: { clients } }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		const env = {
			DESCOPE_PROJECT_ID: `project-${crypto.randomUUID()}`,
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv & { API_SERVICE: { fetch: typeof fetch } };

		// Presented against its own server → resolved.
		const sameServer = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-xserver", client_id: "client-xserver" },
			registeredServerId,
		);
		expect(sameServer?.clientRecordId).toBe("client-record-xserver");

		// Presented against a different server → rejected (no match).
		const otherServer = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-xserver", client_id: "client-xserver" },
			"server-attacker",
		);
		expect(otherServer).toBeNull();
	});
});

describe("intersectScopes", () => {
	it("does not turn read or admin profile authority into execution authority", () => {
		expect(
			intersectScopes(["connections.execute"], ["connections.read"]),
		).toEqual([]);
		expect(
			intersectScopes(["connections.read"], ["connections.admin"]),
		).toEqual([]);
		expect(
			intersectScopes(["connections.admin"], ["connections.execute"]),
		).toEqual([]);
	});
	it("keeps the observer's provider read grant through the live worker profile ceiling", () => {
		const scopes = intersectScopes(
			["connections.read"],
			resolveTediScopes("standard"),
		);
		expect(hasScope(scopes, "connections.read")).toBe(true);
		expect(hasScope(scopes, "connections.execute")).toBe(false);
		expect(hasScope(scopes, "connections.admin")).toBe(false);
	});

	it("returns the subset present in both sets", () => {
		expect(
			intersectScopes(
				["mcp:memory", "mcp:settings", "platform:admin"],
				["mcp:memory", "mcp:observe"],
			),
		).toEqual(["mcp:memory"]);
	});

	it("is a no-op when the client scopes equal the profile scopes", () => {
		const client = ["mcp:memory", "mcp:observe"];
		expect(intersectScopes(client, ["mcp:observe", "mcp:memory"])).toEqual(
			client,
		);
	});

	it("returns empty when the sets are disjoint", () => {
		expect(intersectScopes(["platform:admin"], ["mcp:memory"])).toEqual([]);
	});

	it("preserves client order and de-duplicates", () => {
		expect(
			intersectScopes(
				["mcp:observe", "mcp:memory", "mcp:observe"],
				["mcp:memory", "mcp:observe"],
			),
		).toEqual(["mcp:observe", "mcp:memory"]);
	});

	it("can only narrow — a client scope absent from the profile is dropped", () => {
		expect(
			intersectScopes(["mcp:memory", "platform:admin"], ["mcp:memory"]),
		).toEqual(["mcp:memory"]);
	});
});

describe("resolveFreshExternalAgentAihAuthority", () => {
	it("rechecks provider registration and session on every call and fails closed", async () => {
		const identity = {
			organizationId: "00000000-0000-4000-8000-000000000001",
			principalId: "00000000-0000-4000-8000-000000000002",
			sessionId: "00000000-0000-4000-8000-000000000003",
			clientRecordId: "record",
			clientId: "client",
			mcpServerId: "server",
		};
		let scopes = ["connections.execute"];
		let recordId = identity.clientRecordId;
		let sessionActive = true;
		const fetch = vi.fn(async (request: Request) => {
			const body = request.url.includes("searchMcpClients")
				? {
						clients: [
							{
								id: recordId,
								clientId: identity.clientId,
								scopes,
								tags: [
									"external-agent",
									`external-agent-org:${identity.organizationId}`,
									`external-agent-principal:${identity.principalId}`,
									`external-agent-session:${identity.sessionId}`,
								],
							},
						],
					}
				: sessionActive
					? {
							principal: {
								id: identity.principalId,
								organizationId: identity.organizationId,
								metadata: {},
							},
							session: { id: identity.sessionId },
						}
					: null;
			return new Response(JSON.stringify({ json: body }), {
				headers: { "Content-Type": "application/json" },
			});
		});
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		expect(await resolveFreshExternalAgentAihAuthority(env, identity)).toEqual({
			scopes: ["connections.execute"],
		});
		scopes = [];
		expect(await resolveFreshExternalAgentAihAuthority(env, identity)).toEqual({
			scopes: [],
		});
		recordId = "different";
		expect(
			await resolveFreshExternalAgentAihAuthority(env, identity),
		).toBeNull();
		recordId = identity.clientRecordId;
		sessionActive = false;
		expect(
			await resolveFreshExternalAgentAihAuthority(env, identity),
		).toBeNull();
		expect(
			await resolveFreshExternalAgentAihAuthority(env, {
				...identity,
				mcpServerId: "",
			}),
		).toBeNull();
	});
});

describe("resolveExternalAgentSessionAuth", () => {
	it.each([
		[{}, ["mcp:work.read", "mcp:work.write"]],
		[
			{ platform: "codex-cloud", allowedScopes: ["mcp:work.read"] },
			["mcp:work.read"],
		],
		[{ platform: "codex-cloud", allowedScopes: [] }, []],
	] as const)(
		"uses the live ceiling %j even with unchanged registered scopes",
		async (metadata, expected) => {
			const identity = {
				organizationId: "org",
				principalId: "principal",
				sessionId: "session",
			};
			let liveMetadata: Record<string, unknown> = {};
			const fetch = vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							json: {
								principal: {
									id: identity.principalId,
									organizationId: identity.organizationId,
									metadata: liveMetadata,
								},
								session: { id: identity.sessionId },
							},
						}),
						{ headers: { "Content-Type": "application/json" } },
					),
			);
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			const registered = ["mcp:work.read", "mcp:work.write"];
			expect(
				(
					await resolveExternalAgentSessionAuth(
						env,
						identity,
						"client",
						registered,
					)
				).scopes,
			).toEqual(registered);
			liveMetadata = metadata;
			expect(
				(
					await resolveExternalAgentSessionAuth(
						env,
						identity,
						"client",
						registered,
					)
				).scopes,
			).toEqual(expected);
			expect(fetch).toHaveBeenCalledTimes(2);
		},
	);

	it("accepts only the exact canonical active identity returned by API", async () => {
		const identity = {
			organizationId: "00000000-0000-4000-8000-000000000001",
			principalId: "00000000-0000-4000-8000-000000000002",
			sessionId: "00000000-0000-4000-8000-000000000003",
		};
		let capturedRequest: Request | undefined;
		const fetch = vi.fn(async (request: Request) => {
			capturedRequest = request;
			return new Response(
				JSON.stringify({
					json: {
						principal: {
							id: identity.principalId,
							organizationId: identity.organizationId,
							key: "codex",
							displayName: "Codex",
							status: "active",
						},
						session: {
							id: identity.sessionId,
							organizationId: identity.organizationId,
							principalId: identity.principalId,
							harness: "codex",
							harnessVersion: "1",
							modelProvider: "openai",
							modelId: "gpt-5",
							modelVersion: "1",
							identitySource: "explicit",
							status: "active",
							creditEligible: true,
						},
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		const result = await resolveExternalAgentSessionAuth(
			{ API_SERVICE: { fetch } } as unknown as CloudflareEnv,
			identity,
			"aih-client-record-1",
		);
		expect(result.session.harness).toBe("codex");
		expect(fetch).toHaveBeenCalledWith(
			expect.objectContaining({ method: "POST" }),
		);
		expect(capturedRequest).toBeDefined();
		await expect(capturedRequest!.json()).resolves.toMatchObject({
			json: { clientRecordId: "aih-client-record-1" },
		});
	});
});

describe("request-level reviewed provider read scopes", () => {
	it("resolves the same authority as native and Code Mode dispatch", async () => {
		const tool = {
			toolId: "vendor__get_record",
			writeCapability: "read",
			config: {
				auth: { type: "connection", connectionId: "vendor" },
				connectionReadOnly: true,
			},
		} as unknown as AppTool;
		const request = () =>
			new Request("https://vendor.mcp.tedix.dev/mcp", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: tool.toolId, arguments: {} },
				}),
			});
		expect(await extractRequiredScopes(request(), undefined, [tool])).toEqual([
			"connections.read",
		]);
		expect(
			await extractRequiredScopes(request(), undefined, [
				{ ...tool, writeCapability: "write" },
			]),
		).toEqual(["connections.execute"]);
	});
});

describe("factory approval receipt ingress", () => {
	it.each([true, false])(
		"only accepts the receipt from authenticated kernel bindings (kernel=%s)",
		async (kernel) => {
			const request = new Request("https://mcp.internal/mcp", {
				method: "POST",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Approved-Factory-Request": "sample-approval",
					...(kernel ? { "X-Tedix-Kernel": "true" } : {}),
				},
			});
			const result = await validateAuth(request, {} as CloudflareEnv);
			expect(
				(result as { approvedFactoryRequestId?: string })
					?.approvedFactoryRequestId,
			).toBe(kernel ? "sample-approval" : undefined);
		},
	);
});

describe("Home approval member ingress", () => {
	it.each([true, false])(
		"only names the member on authenticated kernel bindings (kernel=%s)",
		async (kernel) => {
			const request = new Request("https://mcp.internal/mcp", {
				method: "POST",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Approved-Home-User": "user-1",
					...(kernel ? { "X-Tedix-Kernel": "true" } : {}),
				},
			});
			const result = (await validateAuth(request, {} as CloudflareEnv)) as {
				approvedHomeUserId?: string;
				userId?: string;
			};
			expect(result?.approvedHomeUserId).toBe(kernel ? "user-1" : undefined);
			// It never becomes the acting user, so it cannot select a credential.
			expect(result?.userId).toBeUndefined();
		},
	);
});

describe("federated workload session auth", () => {
	const payload = {
		sub: "workload",
		azp: "shared-client",
		tedixWorkloadFederation: true,
		scope: "mcp:work.read mcp:apps.read",
		iss: "Ptest",
		exp: 9999999999,
	};
	it("resolves each bearer hash freshly and bounds it to current principal scopes", async () => {
		const fetch = vi.fn().mockImplementation(() =>
			Response.json({
				json: {
					principal: { id: "principal", organizationId: "org" },
					session: { id: "session" },
					allowedScopes: ["mcp:work.read"],
				},
			}),
		);
		const env = {
			DESCOPE_PROJECT_ID: "Ptest",
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		const first = await resolveAihM2mClientScopeContext(
			env,
			payload,
			"resource",
			{ bearerToken: "token-a" },
		);
		const second = await resolveAihM2mClientScopeContext(
			env,
			payload,
			"resource",
			{ bearerToken: "token-b" },
		);
		expect(first?.scopes).toEqual(["mcp:work.read"]);
		expect(first?.externalAgent?.sessionId).toBe("session");
		expect(first?.clientRecordId).not.toBe(second?.clientRecordId);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch.mock.calls[0]![0].url).toContain(
			"resolveFederatedSessionAuth",
		);
		fetch.mockResolvedValue(
			Response.json({ message: "revoked" }, { status: 401 }),
		);
		await expect(
			resolveAihM2mClientScopeContext(env, payload, "resource", {
				bearerToken: "token-a",
			}),
		).rejects.toThrow();
	});
	it("requires the bearer and never downgrades to registered client auth", async () => {
		const fetch = vi.fn();
		const env = {
			DESCOPE_PROJECT_ID: "Ptest",
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		await expect(
			resolveAihM2mClientScopeContext(env, payload, "resource"),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("internal external-agent session bearer", () => {
	it("authenticates the exact audience and signature, then rechecks scopes and revocation without provider clients", async () => {
		const audience = "https://example.mcp.tedix.dev/mcp";
		const identity = {
			organizationId: "org",
			principalId: "principal",
			sessionId: "session",
		};
		const scopes = ["mcp:work.read", "connections.execute"];
		const secret = "fixture-signing";
		const minted = await exchangeToken({
			subject: {
				sub: "external-agent-session:session",
				organizationId: identity.organizationId,
				scopes,
				expiresAt: Math.floor(Date.now() / 1000) + 300,
			},
			actor: "external-agent:principal",
			audience,
			allowedAudiences: [audience],
			requestedScopes: scopes,
			consentedScopes: scopes,
			actorEntitlement: scopes,
			secret,
		});
		const fetch = vi.fn(async (_request: Request) =>
			Response.json({
				json: {
					principal: {
						id: identity.principalId,
						organizationId: identity.organizationId,
						metadata: { allowedScopes: ["mcp:work.read"] },
					},
					session: { id: identity.sessionId },
					credentialScopes: scopes,
				},
			}),
		);
		const env = {
			PLATFORM_SERVICE_TOKEN: secret,
			DESCOPE_PROJECT_ID: "Ptest",
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		const request = new Request(audience, {
			headers: { Authorization: `Bearer ${minted.token}` },
		});
		const auth = await validateAuth(request, env, {
			expectedAudience: audience,
		});
		expect(auth).toMatchObject({ type: "oauth", scopes: [...scopes].sort() });
		if (!auth || auth instanceof Response || auth.type !== "oauth")
			throw new Error("Expected oauth context");
		const client = await resolveAihM2mClientScopeContext(
			env,
			auth.payload,
			"resource",
			{ bearerToken: minted.token },
		);
		expect(client?.externalAgent).toEqual(identity);
		expect(client?.clientRecordId).toBe(`session:${minted.claims.jti}`);
		expect(fetch).not.toHaveBeenCalled();
		const resolved = await resolveExternalAgentSessionAuth(
			env,
			identity,
			client!.clientRecordId,
			scopes,
		);
		expect(resolved.scopes).toEqual(["mcp:work.read"]);
		expect(
			await resolveFreshExternalAgentAihAuthority(env, {
				...identity,
				clientRecordId: client!.clientRecordId,
				clientId: client!.clientId!,
				mcpServerId: "resource",
			}),
		).toEqual({ scopes: ["mcp:work.read"] });
		expect(
			fetch.mock.calls.every(([req]) =>
				(req as Request).url.includes("resolveSessionAuth"),
			),
		).toBe(true);
		fetch.mockResolvedValue(
			Response.json({ message: "revoked" }, { status: 401 }),
		);
		await expect(
			resolveExternalAgentSessionAuth(
				env,
				identity,
				client!.clientRecordId,
				scopes,
			),
		).rejects.toThrow();
		const wrongAudience = await validateAuth(request, env, {
			expectedAudience: "https://other.example/mcp",
		});
		expect(wrongAudience).toBeInstanceOf(Response);
		expect((wrongAudience as Response).status).toBe(401);
		const wrongKey = await validateAuth(
			request,
			{ ...env, PLATFORM_SERVICE_TOKEN: "other-key" },
			{ expectedAudience: audience },
		);
		expect((wrongKey as Response).status).toBe(401);
	});
});
