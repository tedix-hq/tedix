import { RPCHandler } from "@orpc/server/fetch";
import type { McpNetworkControlConfig } from "@tedix/api-contract/schemas/mcp-network-security";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { userContext } from "../test-context";

const mocks = vi.hoisted(() => ({
	getAppsByOrganization: vi.fn(),
	listSetupToolsForOrganization: vi.fn(),
	getToolsByAppId: vi.fn(),
	getOrganizationById: vi.fn(),
	insertAuditEvent: vi.fn(),
}));

vi.mock("@tedix/auth/client", { spy: true });

vi.mock("@tedix/auth/connections", () => ({
	fetchTenantConnectionToken: async () => ({ accessToken: "test-token" }),
}));

vi.mock("@tedix/db/queries/audit/write", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/audit/write")>()),
	insertAuditEvent: mocks.insertAuditEvent,
}));

vi.mock("@tedix/db/queries/connection-providers", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/connection-providers")
	>()),
	getConnectionProviderById: async () => null,
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getAppsByOrganization: mocks.getAppsByOrganization };
});

vi.mock("@tedix/db/queries/tools/discovery", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	listSetupToolsForOrganization: mocks.listSetupToolsForOrganization,
}));

vi.mock("@tedix/db/queries/tools/app-tools", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getToolsByAppId: mocks.getToolsByAppId,
}));

import { getManagementClient } from "@tedix/auth/client";
import {
	listApprovedDestinations,
	mcpNetworkSecurityContractRouter,
} from "./mcp-network-security";

const context = { db: {} } as unknown as BaseContext;

describe("listApprovedDestinations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getAppsByOrganization.mockResolvedValue([
			{
				id: "app-zeta",
				slug: "zeta",
				customMcpDomain: null,
				metadata: {},
			},
			{
				id: "app-alpha",
				slug: "alpha",
				customMcpDomain: "alpha.example.com",
				metadata: {
					mcpConfig: { upstreamMcpUrl: "https://upstream.alpha.example/mcp" },
				},
			},
		]);
		mocks.listSetupToolsForOrganization.mockResolvedValue([
			{
				id: "tool-1",
				appId: "app-zeta",
				toolId: "zeta.one",
				config: { endpoint: "https://zeta-origin.example/mcp" },
			},
			{
				id: "tool-2",
				appId: "app-alpha",
				toolId: "alpha.one",
				config: { mcpServerUrl: "https://alpha-tools.example/mcp" },
			},
			{
				id: "tool-3",
				appId: "app-alpha",
				toolId: "alpha.two",
				config: {
					baseUrl: "https://alpha-base.example/api",
					endpoint: "no-scheme-endpoint",
				},
			},
		]);
	});

	it("reads all organization tools in one query and sorts destinations by app slug", async () => {
		const destinations = await listApprovedDestinations(context, "org-1");

		expect(mocks.listSetupToolsForOrganization).toHaveBeenCalledTimes(1);
		expect(mocks.listSetupToolsForOrganization).toHaveBeenCalledWith(
			context.db,
			"org-1",
		);
		expect(mocks.getToolsByAppId).not.toHaveBeenCalled();
		expect(destinations).toEqual([
			{ appSlug: "alpha", url: "https://alpha.mcp.tedix.dev/mcp" },
			{ appSlug: "alpha", url: "https://alpha.example.com/" },
			{ appSlug: "alpha", url: "https://upstream.alpha.example/mcp" },
			{ appSlug: "alpha", url: "https://alpha-tools.example/mcp" },
			{ appSlug: "alpha", url: "https://alpha-base.example/api" },
			{ appSlug: "zeta", url: "https://zeta.mcp.tedix.dev/mcp" },
			{ appSlug: "zeta", url: "https://zeta-origin.example/mcp" },
		]);
	});
});

describe("applyPortalOnlyPolicy Cloudflare failures", () => {
	const organizationId = "11111111-1111-4111-8111-111111111111";
	const config: McpNetworkControlConfig = {
		provider: "cloudflare_one",
		mode: "portal_only",
		cloudflareAccountId: "account-1",
		cloudflareConnectionId: "cloudflare",
		portalHostnames: ["portal.example.com"],
		directAccessExceptions: [],
	};
	const handler = new RPCHandler(mcpNetworkSecurityContractRouter);
	const fetchGateway = vi.fn<typeof fetch>();

	beforeEach(() => {
		vi.clearAllMocks();
		fetchGateway.mockReset();
		vi.stubGlobal("fetch", fetchGateway);
		vi.mocked(getManagementClient).mockReturnValue(
			{} as ReturnType<typeof getManagementClient>,
		);
		mocks.getOrganizationById.mockResolvedValue({
			descopeTenantId: "tenant-1",
			metadata: { mcpNetworkControl: config },
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	async function applyPolicy() {
		const result = await handler.handle(
			new Request("https://api.tedix.test/rpc/applyPortalOnlyPolicy", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					json: {
						organizationId,
						dryRun: false,
						confirmation: "apply_portal_only",
					},
				}),
			}),
			{
				prefix: "/rpc",
				context: userContext({
					organizationId,
					userRole: "admin",
					permissions: ["settings:manage"],
					env: {
						ENVIRONMENT: "test",
						DESCOPE_PROJECT_ID: "test-project",
						DESCOPE_MANAGEMENT_KEY: "test-key",
					} as CloudflareEnv,
				}),
			},
		);
		expect(result.matched).toBe(true);
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
		return result.response!;
	}

	it("aborts a hanging fetch and returns 503", async () => {
		const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => nativeTimeout(10));
		fetchGateway.mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					const signal = init?.signal;
					expect(signal).toBeInstanceOf(AbortSignal);
					signal?.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				}),
		);

		const response = await applyPolicy();

		expect(timeout).toHaveBeenCalledWith(10_000);
		expect(fetchGateway).toHaveBeenCalledTimes(1);
		expect(response.status).toBe(503);
		await expect(response.json()).resolves.toMatchObject({
			json: { code: "SERVICE_UNAVAILABLE" },
		});
	}, 1_000);

	it("returns 502 for an HTML upstream error without parsing it", async () => {
		const upstream = new Response("<html>Bad Gateway</html>", { status: 502 });
		const parse = vi.spyOn(upstream, "json");
		fetchGateway.mockResolvedValueOnce(upstream);

		const response = await applyPolicy();

		expect(parse).not.toHaveBeenCalled();
		expect(fetchGateway).toHaveBeenCalledTimes(1);
		expect(response.status).toBe(502);
		await expect(response.json()).resolves.toMatchObject({
			json: { code: "BAD_GATEWAY" },
		});
	});

	it("returns 502 when Cloudflare refuses the rule write with success: false", async () => {
		fetchGateway
			.mockResolvedValueOnce(Response.json({ success: true, result: [] }))
			.mockResolvedValueOnce(
				Response.json({
					success: false,
					errors: [{ message: "Rule rejected" }],
				}),
			);

		const response = await applyPolicy();

		expect(fetchGateway).toHaveBeenCalledTimes(2);
		expect(fetchGateway.mock.calls[1]?.[1]).toMatchObject({
			method: "POST",
			signal: expect.any(AbortSignal),
		});
		expect(response.status).toBe(502);
		await expect(response.json()).resolves.toMatchObject({
			json: { code: "BAD_GATEWAY" },
		});
	});
});
