import { exchangeToken } from "@tedix/auth/token-exchange";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { billingHandlers } from "../../dev/local-fixtures/billing-handlers";
import { handleOsRequest } from "../worker";
import { handleTediConsole } from "./tedi-console";
const snapshot = {
	tediId: "atlas",
	name: "Atlas <script>",
	readOnly: true,
	workspaces: [
		{
			id: "research",
			name: "Research <img>",
			description: "<script>untrusted</script>",
		},
	],
	outputs: [{ id: "report", title: "Report <script>", kind: "document" }],
};
function api() {
	return {
		fetch: vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe("Bearer tcs_fictional");
			expect(request.headers.get("X-Tedix-Tenant-Id")).toBe("tenant-acme");
			expect(request.headers.get("Cookie")).toBeNull();
			expect(request.headers.get("X-Service-Binding")).toBeNull();
			return Response.json({ json: snapshot });
		}),
	};
}
describe("tedi console browser identity", () => {
	it("does not consume a human console cookie", async () => {
		const binding = api();
		const response = await handleTediConsole(
			new Request("https://acme.os.example/tedi-console", {
				headers: { Cookie: "__Host-tedix-os-session=human" },
			}),
			binding,
			"tenant-acme",
		);
		expect(response.status).toBe(401);
		expect(binding.fetch).not.toHaveBeenCalled();
	});
	it("installs only an explicit restricted credential as a separate HttpOnly host cookie", async () => {
		const response = await handleTediConsole(
			new Request("https://acme.os.example/tedi-console/session", {
				method: "POST",
				headers: {
					Authorization: "Bearer tcs_fictional",
					Cookie: "__Host-tedix-os-session=human",
					"X-Service-Binding": "true",
				},
			}),
			api(),
			"tenant-acme",
		);
		expect(response.status).toBe(303);
		expect(response.headers.get("Set-Cookie")).toBe(
			"__Host-tedix-tedi-console=tcs_fictional; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300",
		);
		expect(response.headers.get("Location")).toBe("/tedi-console");
	});
	it("renders escaped read-only data and revalidates the credential at the API", async () => {
		const binding = api();
		const response = await handleTediConsole(
			new Request("https://acme.os.example/tedi-console?workspace=research", {
				headers: {
					Cookie:
						"__Host-tedix-tedi-console=tcs_fictional; __Host-tedix-os-session=human",
				},
			}),
			binding,
			"tenant-acme",
		);
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain("Read-only");
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("<script>");
		expect(binding.fetch).toHaveBeenCalledTimes(1);
	});
	it("fails closed on tenant refusal and rejects write methods", async () => {
		const binding = {
			fetch: vi.fn(async () =>
				Response.json({ json: { code: "FORBIDDEN" } }, { status: 403 }),
			),
		};
		expect(
			(
				await handleTediConsole(
					new Request("https://other.os.example/tedi-console", {
						headers: { Cookie: "__Host-tedix-tedi-console=tcs_fictional" },
					}),
					binding,
					"tenant-other",
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleTediConsole(
					new Request("https://acme.os.example/tedi-console", {
						method: "POST",
					}),
					binding,
					"tenant-acme",
				)
			).status,
		).toBe(405);
	});
});

describe("agent Workspace checks", () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	const executionId = "22222222-2222-4222-8222-222222222222";
	const audience = "https://acme-unified.mcp.tedix.dev/mcp";
	const scope = ["mcp:apps.read"];
	const viewUrl = `https://acme.os.tedix.dev/tedi-console?workspace=${workspaceId}`;

	// The sandbox sends page reads gzip-compressed.
	async function packed(value: unknown) {
		const gzip = await new Response(
			new Blob([JSON.stringify(value)])
				.stream()
				.pipeThrough(new CompressionStream("gzip")),
		).arrayBuffer();
		return { gzipBase64: btoa(String.fromCharCode(...new Uint8Array(gzip))) };
	}

	async function agentToken(
		organizationId = "acme-org",
		target = audience,
		scopes = scope,
	) {
		return (
			await exchangeToken({
				secret: "fictional signing key for the agent check tests",
				subject: {
					sub: "external-agent-session:agent-session",
					organizationId,
					scopes,
					expiresAt: Math.floor(Date.now() / 1000) + 300,
				},
				actor: "external-agent:agent",
				audience: target,
				allowedAudiences: [target],
				requestedScopes: scopes,
				consentedScopes: scopes,
				actorEntitlement: scopes,
			})
		).token;
	}

	it("admits only the configured app pages, binding metadata reads and config-version changes under the agent bearer", async () => {
		const organizationId = "55555555-5555-4555-8555-555555555555";
		const appId = "33333333-3333-4333-8333-333333333333";
		const secretId = "44444444-4444-4444-8444-444444444444";
		const versionId = "66666666-6666-4666-8666-666666666666";
		const adapterId = "test-adapter";
		const version = {
			id: versionId,
			appId,
			version: 1,
			status: "draft",
			config: { check: true },
			changeSummary: null,
			publishedAt: null,
			publishedBy: null,
			activatedAt: null,
			activatedBy: null,
			createdBy: null,
			createdAt: "2026-12-11T10:00:00.000Z",
			updatedAt: "2026-12-11T10:00:00.000Z",
		};
		const approval =
			"Human approval required. Request 77777777-7777-4777-8777-777777777777 (pending): https://app-fixture.os.tedix.dev/approvals/77777777-7777-4777-8777-777777777777.";
		const token = await agentToken(
			organizationId,
			"https://app-fixture-unified.mcp.tedix.dev/mcp",
		);
		const gateway = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			const calls = {
				[`apps.get_apps_by_id_with_tools(${JSON.stringify({ appId })})`]: {
					app: {
						id: appId,
						organizationId,
						name: "Test app",
						slug: "test-app",
						activeConfigVersionId: null,
						metadata: { credential: "discarded" },
					},
				},
				[`apps.list_adapters_using_secret(${JSON.stringify({ secretId, secretScope: "app" })})`]:
					{
						adapterIds: [adapterId],
					},
				[`apps.list_adapter_bindings_by_adapter(${JSON.stringify({ adapterId })})`]:
					{ bindings: [] },
				[`apps.list_config_versions(${JSON.stringify({ appId })})`]: [version],
				[`apps.create_config_version(${JSON.stringify({ appId, config: { check: true } })})`]:
					version,
			};
			const result = Object.entries(calls).find(([call]) =>
				code.includes(call),
			)?.[1];
			// The sandbox returns a refused change's reason unpacked.
			const refused = code.includes("apps.publish_config_version(")
				? { refused: approval }
				: undefined;
			expect(result ?? refused).toBeDefined();
			return Response.json({
				id: body.id,
				result: {
					structuredContent: {
						executionId,
						result: refused ?? (await packed(result)),
					},
				},
			});
		});
		const api = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: { fetch: async () => new Response("OS shell") },
			API_SERVICE: { fetch: api },
			MCP_SERVICE: { fetch: gateway },
			TEDIX_AGENT_BROWSER_APP_FIXTURE: JSON.stringify({
				organizationId,
				appId,
				secretIds: [secretId],
				adapterIds: [adapterId],
			}),
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "tenant-acme",
		});
		const call = (
			path: string,
			input?: object,
			fixture = env.TEDIX_AGENT_BROWSER_APP_FIXTURE,
		) =>
			handleOsRequest(
				new Request(`https://app-fixture.os.tedix.dev${path}`, {
					headers: {
						Authorization: `Bearer ${token}`,
						Cookie: "__Host-tedix-os-session=human",
						Accept: input ? "application/json" : "text/html",
					},
					...(input
						? { method: "POST", body: JSON.stringify({ json: input }) }
						: {}),
				}),
				{ ...env, TEDIX_AGENT_BROWSER_APP_FIXTURE: fixture },
				resolve,
			);
		for (const tab of ["settings", "tools"]) {
			const response = await call(`/apps/${appId}/${tab}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
				executionId,
			);
		}
		const app = await call("/api/rpc/apps/getByIdWithTools", { appId });
		expect(await app.text()).not.toContain("discarded");
		const usagePath = "/api/rpc/adapterBindings/listAdaptersUsingSecret";
		const bindingsPath = "/api/rpc/adapterBindings/listByAdapter";
		expect(
			await (await call(usagePath, { secretId, secretScope: "app" })).json(),
		).toEqual({ json: { adapterIds: [adapterId] } });
		expect(await (await call(bindingsPath, { adapterId })).json()).toEqual({
			json: { bindings: [] },
		});
		expect(
			await (await call("/api/rpc/apps/listConfigVersions", { appId })).json(),
		).toEqual({ json: [version] });
		expect(
			await (
				await call("/api/rpc/apps/createConfigVersion", {
					appId,
					config: { check: true },
				})
			).json(),
		).toEqual({ json: version });
		const publish = await call("/api/rpc/apps/publishConfigVersion", {
			appId,
			versionId,
		});
		expect(publish.status).toBe(403);
		expect(await publish.json()).toEqual({
			json: { defined: true, code: "FORBIDDEN", message: approval },
		});
		gateway.mockClear();
		for (const path of [
			"/api/rpc/apps/createConfigVersion",
			"/api/rpc/apps/activateConfigVersion",
		])
			expect(
				(await call(path, { appId: secretId, versionId, config: {} })).status,
			).toBe(400);
		expect(
			(
				await call(
					"/api/rpc/apps/activateConfigVersion",
					{ appId, versionId },
					"",
				)
			).status,
		).toBe(403);
		expect((await call(`/apps/${secretId}/settings`)).status).toBe(403);
		expect((await call(`/apps/${appId}/settings`, undefined, "")).status).toBe(
			403,
		);
		expect(
			(await call("/api/rpc/apps/getByIdWithTools", { appId: secretId }))
				.status,
		).toBe(400);
		expect(
			(await call(usagePath, { secretId, secretScope: "organization" })).status,
		).toBe(400);
		expect(
			(await call(bindingsPath, { adapterId: "other-adapter" })).status,
		).toBe(400);
		expect(
			(await call("/api/rpc/appSecrets/get", { appId, secretId })).status,
		).toBe(403);
		expect((await call("/api/rpc/adapterBindings/set", {})).status).toBe(403);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it("admits Billing Overview, daily windows and own-organization Recent calls only through the agent gateway", async () => {
		const organizationId = "55555555-5555-4555-8555-555555555555";
		const host = "https://billing-check.os.tedix.dev";
		const audience = "https://billing-check-unified.mcp.tedix.dev/mcp";
		const token = await agentToken(organizationId, audience, [
			"mcp:billing.read",
		]);
		const rows = [
			{ day: "2026-09-10", aiPercent: 1, toolRunPercent: 2, toolPercent: 3 },
		];
		const toolCalls: string[] = [];
		const gateway = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			toolCalls.push(code);
			const value = code.includes("billing.get_billing_overview({})")
				? billingHandlers["billing/getOverview"]!(undefined as never)
				: { data: rows };
			return Response.json({
				id: body.id,
				result: {
					structuredContent: { executionId, result: await packed(value) },
				},
			});
		});
		const api = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: { fetch: async () => new Response("OS shell") },
			API_SERVICE: { fetch: api },
			MCP_SERVICE: { fetch: gateway },
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "tenant-acme",
		});
		const call = (path: string, input?: object, bearer = token) =>
			handleOsRequest(
				new Request(`${host}${path}`, {
					headers: {
						Authorization: `Bearer ${bearer}`,
						Cookie: "__Host-tedix-os-session=human",
						Accept: input ? "application/json" : "text/html",
					},
					...(input
						? { method: "POST", body: JSON.stringify({ json: input }) }
						: {}),
				}),
				env,
				resolve,
			);
		const document = await call("/admin/billing");
		expect(document.status).toBe(200);
		expect(document.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
			executionId,
		);
		expect(document.headers.get("Set-Cookie")).toBeNull();
		expect((await call("/api/rpc/billing/getOverview", {})).status).toBe(200);
		const daily = "/api/rpc/billing/getDailyUsage";
		for (const window of ["month", "30d", "7d"]) {
			const response = await call(daily, { window });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ json: rows });
			expect(response.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
				executionId,
			);
			expect(toolCalls.at(-1)).toContain(
				`billing.get_daily_usage(${JSON.stringify({ window })})`,
			);
		}
		const ledger = "/api/rpc/orgUsage/getBillingLedger";
		const ledgerInput = { organizationId, period: "30d", limit: 50 };
		await call(ledger, ledgerInput);
		expect(toolCalls.at(-1)).toContain(
			`organizations.get_billing_ledger(${JSON.stringify(ledgerInput)})`,
		);
		gateway.mockClear();
		expect(
			(await call(ledger, { ...ledgerInput, organizationId: "other-org" }))
				.status,
		).toBe(403);
		expect((await call(ledger, { ...ledgerInput, limit: 51 })).status).toBe(
			400,
		);
		expect((await call(daily, { window: "90d" })).status).toBe(400);
		expect((await call("/admin/billing?tab=limits")).status).toBe(403);
		expect((await call("/admin/billing?checkout=success")).status).toBe(403);
		expect((await call("/api/rpc/billing/setCreditCaps", {})).status).toBe(403);
		expect(
			(
				await call(
					daily,
					{ window: "month" },
					await agentToken("other-org", audience),
				)
			).status,
		).toBe(401);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it("opens Team read-only through the agent's own member reads in its organization", async () => {
		const organizationId = "55555555-5555-4555-8555-555555555555";
		const host = "https://team-check.os.tedix.dev";
		const audience = "https://team-check-unified.mcp.tedix.dev/mcp";
		const token = await agentToken(organizationId, audience, [
			"mcp:settings.read",
		]);
		const memberView = {
			id: "66666666-6666-4666-8666-666666666666",
			email: "ada@acme.example",
			name: "Ada",
			avatarUrl: null,
			role: "member",
			kind: "external_agent",
			customPermissions: ["team:read"],
			status: "active",
		};
		const timestamp = "2026-01-11T00:00:00Z";
		const member = {
			...memberView,
			organizationId,
			descopeUserId: "sign-in-id",
			userId: "member-user-id",
			representedUserId: "represented-user-id",
			representedUserName: "Represented User",
			invitedBy: "inviter-user-id",
			invitedAt: timestamp,
			inviteAcceptedAt: timestamp,
			lastActiveAt: timestamp,
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		const pagination = { limit: 25, offset: 0, total: 1, hasMore: false };
		const scopes = [
			{
				scope: "mcp:work.read",
				label: "work read",
				description: "View Work",
				humanOnly: false,
			},
		];
		const toolCalls: string[] = [];
		const gateway = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			toolCalls.push(code);
			const value = code.includes("organizations.list_capability_scopes(")
				? { data: scopes }
				: code.includes("organizations.get_member(")
					? { data: member }
					: {
							data: [member],
							pagination,
						};
			return Response.json({
				id: body.id,
				result: {
					structuredContent: { executionId, result: await packed(value) },
				},
			});
		});
		const api = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: { fetch: async () => new Response("OS shell") },
			API_SERVICE: { fetch: api },
			MCP_SERVICE: { fetch: gateway },
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "tenant-acme",
		});
		const call = (path: string, input?: object, bearer = token) =>
			handleOsRequest(
				new Request(`${host}${path}`, {
					headers: {
						Authorization: `Bearer ${bearer}`,
						Accept: input ? "application/json" : "text/html",
					},
					...(input
						? { method: "POST", body: JSON.stringify({ json: input }) }
						: {}),
				}),
				env,
				resolve,
			);

		for (const path of ["/team", "/team?tab=members&page=1&status=active"]) {
			const document = await call(path);
			expect(document.status).toBe(200);
			expect(document.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
				executionId,
			);
			expect(toolCalls.at(-1)).toContain(
				`organizations.list_members(${JSON.stringify({ organizationId, limit: 1, offset: 0 })})`,
			);
		}
		const list = await call("/api/rpc/members/listMembers", {
			organizationId,
			limit: 25,
			offset: 0,
		});
		expect(list.status).toBe(200);
		expect(await list.json()).toEqual({
			json: { data: [memberView], pagination },
		});
		const access = await call("/api/rpc/members/getMember", {
			organizationId,
			memberId: member.id,
		});
		expect(access.status).toBe(200);
		expect(await access.json()).toEqual({ json: { data: memberView } });
		const described = await call("/api/rpc/members/listCapabilityScopes", {
			organizationId,
		});
		expect(await described.json()).toEqual({ json: { data: scopes } });

		gateway.mockClear();
		// Another organization's members, member changes and the other Team
		// tabs never reach the gateway or the human API.
		const otherOrganizationId = "77777777-7777-4777-8777-777777777777";
		for (const [path, input] of [
			["/api/rpc/members/listMembers", {}],
			["/api/rpc/members/getMember", { memberId: member.id }],
			["/api/rpc/members/listCapabilityScopes", {}],
		] as const)
			expect(
				(await call(path, { ...input, organizationId: otherOrganizationId }))
					.status,
			).toBe(403);
		for (const write of [
			"setMemberPermissions",
			"updateMemberRole",
			"removeMember",
			"inviteMember",
		])
			expect(
				(
					await call(`/api/rpc/members/${write}`, {
						organizationId,
						memberId: member.id,
						role: "admin",
						permissions: ["team:manage"],
						email: "eve@acme.example",
					})
				).status,
			).toBe(403);
		for (const path of ["/team?tab=tedis", "/team?tab=roles", "/team/new"])
			expect((await call(path)).status).toBe(403);
		expect(
			(
				await call(
					"/api/rpc/members/listCapabilityScopes",
					{ organizationId },
					await agentToken("other-org", audience),
				)
			).status,
		).toBe(401);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it("rejects a human credential, a different organization and mutation requests before reaching the gateway", async () => {
		const service = { fetch: vi.fn() };
		const gateway = { service, tenantSlug: "acme", organizationId: "acme-org" };
		const validToken = await agentToken();
		for (const [method, token, status] of [
			["GET", "human-jwt", 401],
			["GET", await agentToken("other-org"), 401],
			["POST", validToken, 405],
		] as const) {
			const response = await handleTediConsole(
				new Request(viewUrl, {
					method,
					headers: { Authorization: `Bearer ${token}` },
				}),
				api(),
				"tenant-acme",
				gateway,
			);
			expect(response.status).toBe(status);
		}
		expect(service.fetch).not.toHaveBeenCalled();
	});

	it("does not render a credential the gateway refuses", async () => {
		const service = {
			fetch: vi.fn(async () => new Response(null, { status: 401 })),
		};
		const response = await handleTediConsole(
			new Request(viewUrl, {
				headers: { Authorization: `Bearer ${await agentToken()}` },
			}),
			api(),
			"tenant-acme",
			{ service, tenantSlug: "acme", organizationId: "acme-org" },
		);
		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain(workspaceId);
	});

	it("does not forward credentials to a redirect target", async () => {
		const service = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.url).toBe(audience);
				expect(request.redirect).toBe("manual");
				return Response.redirect("https://other.example/mcp", 307);
			}),
		};
		const response = await handleTediConsole(
			new Request(viewUrl, {
				headers: { Authorization: `Bearer ${await agentToken()}` },
			}),
			api(),
			"tenant-acme",
			{ service, tenantSlug: "acme", organizationId: "acme-org" },
		);
		expect(service.fetch).toHaveBeenCalledOnce();
		expect(response.status).toBe(503);
		expect(response.headers.get("Location")).toBeNull();
	});
});
