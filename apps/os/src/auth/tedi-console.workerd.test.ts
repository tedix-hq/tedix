import { exchangeToken } from "@tedix/auth/token-exchange";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { billingHandlers } from "../../dev/local-fixtures/billing-handlers";
import { handleOsRequest } from "../worker";
import { handleTediConsole } from "./tedi-console";

const tenantId = "tenant-acme";
const humanCookie = "__Host-tedix-os-session=human";
const consoleCookie = "__Host-tedix-tedi-console=tcs_fictional";
const consoleUrl = "https://acme.os.tedix.dev/tedi-console";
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

describe("tedi console browser identity", () => {
	it("does not consume a human console cookie", async () => {
		const fetch = vi.fn();
		const response = await handleTediConsole(
			new Request(consoleUrl, { headers: { Cookie: humanCookie } }),
			{ fetch },
			tenantId,
		);
		expect(response.status).toBe(401);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("installs a restricted host cookie and revalidates it before rendering escaped data", async () => {
		const fetch = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe("Bearer tcs_fictional");
			expect(request.headers.get("X-Tedix-Tenant-Id")).toBe(tenantId);
			expect(request.headers.get("Cookie")).toBeNull();
			expect(request.headers.get("X-Service-Binding")).toBeNull();
			return Response.json({ json: snapshot });
		});
		const install = await handleTediConsole(
			new Request(`${consoleUrl}/session`, {
				method: "POST",
				headers: {
					Authorization: "Bearer tcs_fictional",
					Cookie: humanCookie,
					"X-Service-Binding": "true",
				},
			}),
			{ fetch },
			tenantId,
		);
		expect(install.status).toBe(303);
		const cookie = install.headers.get("Set-Cookie");
		expect(cookie).toBe(
			`${consoleCookie}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300`,
		);
		expect(install.headers.get("Location")).toBe("/tedi-console");

		const response = await handleTediConsole(
			new Request(`${consoleUrl}?workspace=research`, {
				headers: { Cookie: `${cookie?.split(";")[0]}; ${humanCookie}` },
			}),
			{ fetch },
			tenantId,
		);
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain("Read-only");
		expect(html).toContain("Report &lt;script&gt;");
		expect(html).not.toContain("<script>");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("fails closed when the API refuses the console cookie on another tenant", async () => {
		const fetch = vi.fn(async (request: Request) => {
			expect(request.headers.get("X-Tedix-Tenant-Id")).toBe("tenant-other");
			return Response.json({ json: { code: "FORBIDDEN" } }, { status: 403 });
		});
		const response = await handleTediConsole(
			new Request("https://other.os.tedix.dev/tedi-console", {
				headers: { Cookie: consoleCookie },
			}),
			{ fetch },
			"tenant-other",
		);
		expect(response.status).toBe(403);
		expect(fetch).toHaveBeenCalledOnce();
	});
});

const executionId = "22222222-2222-4222-8222-222222222222";
const organizationId = "55555555-5555-4555-8555-555555555555";
const otherOrganizationId = "77777777-7777-4777-8777-777777777777";

// The sandbox sends page reads gzip-compressed.
async function packed(value: unknown) {
	const gzip = await new Response(
		new Blob([JSON.stringify(value)])
			.stream()
			.pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
	return { gzipBase64: btoa(String.fromCharCode(...new Uint8Array(gzip))) };
}

async function agentToken(slug: string, scope: string, org = organizationId) {
	const audience = `https://${slug}-unified.mcp.tedix.dev/mcp`;
	const scopes = [scope];
	return (
		await exchangeToken({
			secret: "fictional signing key for the agent check tests",
			subject: {
				sub: "external-agent-session:agent-session",
				organizationId: org,
				scopes,
				expiresAt: Math.floor(Date.now() / 1000) + 300,
			},
			actor: "external-agent:agent",
			audience,
			allowedAudiences: [audience],
			requestedScopes: scopes,
			consentedScopes: scopes,
			actorEntitlement: scopes,
		})
	).token;
}

async function agentPage(
	slug: string,
	scope: string,
	replies: Record<string, unknown>,
	fixture?: object,
) {
	const token = await agentToken(slug, scope);
	const gateway = vi.fn(async (request: Request) => {
		expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
		expect(request.headers.get("Cookie")).toBeNull();
		const { id, method, params } = (await request.json()) as {
			id: number;
			method: string;
			params: { arguments: { code: string } };
		};
		if (method === "server/discover") {
			return Response.json({
				id,
				result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
			});
		}
		const tool = /await ([\w.]+)\(/.exec(params.arguments.code)?.[1];
		const reply = tool && replies[tool];
		expect(reply, `No gateway fixture for ${tool}`).toBeDefined();
		if (reply instanceof Response) return reply;
		// A write that needs approval returns its refusal without compression.
		const result =
			reply && typeof reply === "object" && "refused" in reply
				? reply
				: await packed(reply);
		return Response.json({
			id,
			result: { structuredContent: { executionId, result } },
		});
	});
	const api = vi.fn(async () => Response.json({}));
	const call = (path: string, input?: object) =>
		handleOsRequest(
			new Request(`https://${slug}.os.tedix.dev${path}`, {
				headers: {
					Authorization: `Bearer ${token}`,
					Cookie: humanCookie,
					Accept: input ? "application/json" : "text/html",
				},
				...(input && { method: "POST", body: JSON.stringify({ json: input }) }),
			}),
			{
				ASSETS: { fetch: async () => new Response("OS shell") },
				API_SERVICE: { fetch: api },
				MCP_SERVICE: { fetch: gateway },
				TEDIX_AGENT_BROWSER_APP_FIXTURE: JSON.stringify(fixture),
			},
			async () => ({
				provisioned: true,
				organizationId,
				descopeTenantId: tenantId,
			}),
		);
	return { call, gateway, api };
}

describe("agent browser pages", () => {
	it("admits only the configured app pages, binding metadata reads and config-version changes under the agent bearer", async () => {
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
		const { call, gateway, api } = await agentPage(
			"app-fixture",
			"mcp:apps.read",
			{
				"apps.get_apps_by_id_with_tools": {
					app: {
						id: appId,
						organizationId,
						name: "Test app",
						slug: "test-app",
						activeConfigVersionId: null,
						metadata: { credential: "discarded" },
					},
				},
				"apps.list_adapters_using_secret": { adapterIds: [adapterId] },
				"apps.list_adapter_bindings_by_adapter": { bindings: [] },
				"apps.list_config_versions": [version],
				"apps.create_config_version": version,
				"apps.publish_config_version": { refused: approval },
			},
			{ organizationId, appId, secretIds: [secretId], adapterIds: [adapterId] },
		);
		const document = await call(`/apps/${appId}/settings`);
		expect(document.status).toBe(200);
		expect(document.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
			executionId,
		);
		const app = await call("/api/rpc/apps/getByIdWithTools", { appId });
		expect(app.status).toBe(200);
		const appBody = await app.json();
		expect(appBody).toHaveProperty("json.app.id", appId);
		expect(appBody).not.toHaveProperty("json.app.metadata");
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
		expect(
			(
				await call("/api/rpc/apps/activateConfigVersion", {
					appId: secretId,
					versionId,
				})
			).status,
		).toBe(400);
		expect((await call(`/apps/${secretId}/settings`)).status).toBe(403);
		expect(
			(await call(usagePath, { secretId, secretScope: "organization" })).status,
		).toBe(400);
		expect(
			(await call(bindingsPath, { adapterId: "other-adapter" })).status,
		).toBe(400);
		expect(
			(await call("/api/rpc/appSecrets/get", { appId, secretId })).status,
		).toBe(403);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();

		const unconfigured = await agentPage("app-fixture", "mcp:apps.read", {});
		expect(
			(
				await unconfigured.call("/api/rpc/apps/activateConfigVersion", {
					appId,
					versionId,
				})
			).status,
		).toBe(403);
		expect(unconfigured.gateway).not.toHaveBeenCalled();
		expect(unconfigured.api).not.toHaveBeenCalled();
	});

	it("routes Billing reads through the agent gateway and blocks cross-organization and write requests", async () => {
		const rows = [
			{ day: "2026-09-10", aiPercent: 1, toolRunPercent: 2, toolPercent: 3 },
		];
		const { call, gateway, api } = await agentPage(
			"billing-check",
			"mcp:billing.read",
			{
				"billing.get_billing_overview": billingHandlers["billing/getOverview"]!(
					undefined as never,
				),
				"billing.get_daily_usage": { data: rows },
				"organizations.get_billing_ledger": new Response(null, { status: 401 }),
			},
		);
		const document = await call("/admin/billing");
		expect(document.status).toBe(200);
		expect(document.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
			executionId,
		);
		expect(document.headers.get("Set-Cookie")).toBeNull();
		const daily = "/api/rpc/billing/getDailyUsage";
		expect(await (await call(daily, { window: "7d" })).json()).toEqual({
			json: rows,
		});
		const ledger = "/api/rpc/orgUsage/getBillingLedger";
		const ledgerInput = { organizationId, period: "30d", limit: 50 };
		// A same-organization request reaches the gateway, which may still refuse it.
		expect((await call(ledger, ledgerInput)).status).toBe(401);
		gateway.mockClear();
		expect(
			(
				await call(ledger, {
					...ledgerInput,
					organizationId: otherOrganizationId,
				})
			).status,
		).toBe(403);
		expect((await call(ledger, { ...ledgerInput, limit: 51 })).status).toBe(
			400,
		);
		expect((await call("/admin/billing?checkout=success")).status).toBe(403);
		expect((await call("/api/rpc/billing/setCreditCaps", {})).status).toBe(403);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it("opens Team read-only through the agent's own member reads in its organization", async () => {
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
		const member = {
			...memberView,
			organizationId,
			descopeUserId: "sign-in-id",
			representedUserId: "represented-user-id",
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
		const { call, gateway, api } = await agentPage(
			"team-check",
			"mcp:settings.read",
			{
				"organizations.list_members": { data: [member], pagination },
				"organizations.get_member": { data: member },
				"organizations.list_capability_scopes": { data: scopes },
			},
		);
		const document = await call("/team?tab=members&page=1&status=active");
		expect(document.status).toBe(200);
		expect(document.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
			executionId,
		);
		const list = await call("/api/rpc/members/listMembers", {
			organizationId,
			limit: 25,
			offset: 0,
		});
		expect(await list.json()).toEqual({
			json: { data: [memberView], pagination },
		});
		const access = await call("/api/rpc/members/getMember", {
			organizationId,
			memberId: member.id,
		});
		expect(await access.json()).toEqual({ json: { data: memberView } });
		const described = await call("/api/rpc/members/listCapabilityScopes", {
			organizationId,
		});
		expect(await described.json()).toEqual({ json: { data: scopes } });

		gateway.mockClear();
		// Another organization's members, member changes and the other Team
		// tabs never reach the gateway or the human API.
		for (const [path, input] of [
			["/api/rpc/members/listMembers", {}],
			["/api/rpc/members/getMember", { memberId: member.id }],
			["/api/rpc/members/listCapabilityScopes", {}],
		] as const)
			expect(
				(await call(path, { ...input, organizationId: otherOrganizationId }))
					.status,
			).toBe(403);
		expect(
			(
				await call("/api/rpc/members/updateMemberRole", {
					organizationId,
					memberId: member.id,
					role: "admin",
				})
			).status,
		).toBe(403);
		expect((await call("/team?tab=roles")).status).toBe(403);
		expect((await call("/team/new")).status).toBe(403);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});
});

describe("agent Workspace checks", () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	const viewUrl = `${consoleUrl}?workspace=${workspaceId}`;
	const tokenFor = (slug = "acme", org = organizationId) =>
		agentToken(slug, "mcp:apps.read", org);
	const api = { fetch: vi.fn() };

	function checkWorkspace(
		service: NonNullable<Parameters<typeof handleTediConsole>[3]>["service"],
		token: string,
		method = "GET",
	) {
		return handleTediConsole(
			new Request(viewUrl, {
				method,
				headers: { Authorization: `Bearer ${token}` },
			}),
			api,
			tenantId,
			{ service, tenantSlug: "acme", organizationId },
		);
	}

	it("rejects human, wrong-organization and wrong-audience credentials and writes before reaching the gateway", async () => {
		const service = { fetch: vi.fn() };
		for (const [method, token, status] of [
			["GET", "human-jwt", 401],
			["GET", await tokenFor("acme", otherOrganizationId), 401],
			["GET", await tokenFor("other"), 401],
			["POST", await tokenFor(), 405],
		] as const) {
			const response = await checkWorkspace(service, token, method);
			expect(response.status).toBe(status);
		}
		expect(service.fetch).not.toHaveBeenCalled();
	});

	it("does not render a credential the gateway refuses", async () => {
		const service = {
			fetch: vi.fn(async () => new Response(null, { status: 401 })),
		};
		const response = await checkWorkspace(service, await tokenFor());
		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain(workspaceId);
	});

	it("does not forward credentials to a redirect target", async () => {
		const service = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.url).toBe("https://acme-unified.mcp.tedix.dev/mcp");
				expect(request.redirect).toBe("manual");
				return Response.redirect("https://other.example/mcp", 307);
			}),
		};
		const response = await checkWorkspace(service, await tokenFor());
		expect(service.fetch).toHaveBeenCalledOnce();
		expect(response.status).toBe(503);
		expect(response.headers.get("Location")).toBeNull();
	});
});
