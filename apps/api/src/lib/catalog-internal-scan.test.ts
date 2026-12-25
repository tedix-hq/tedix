import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	createCatalogScanFetch,
	externalCatalogScanHeaders,
} from "./catalog-internal-scan";
import { scanApp } from "../workflows/mcp-scan-app";
import { connectMcpServer } from "./mcp-client-scan";

const token = "platform-scan-token";
const hostSettings = {
	SITE_BUILDER_HOSTNAME: "builder.installation.example",
	CMS_TENANT_HOST_SUFFIX: "cms.installation.example",
	MCP_URL: "https://gateway.installation.example",
	PLATFORM_SERVICE_TOKEN: token,
};

afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

describe("catalog scan transport", () => {
	it.each([
		["https://builder.tedix.dev/mcp", "cms", "published-site", null],
		["https://builder.installation.example/mcp", "cms", "published-site", null],
		[
			"https://builder.installation.example/mcp?org=selected",
			"cms",
			"selected",
			null,
		],
		["https://store.cms.installation.example/mcp", "cms", "store", null],
		[
			"https://gateway.installation.example/mcp",
			"mcp",
			null,
			"gateway.installation.example",
		],
		[
			"https://docs.gateway.installation.example/mcp/",
			"mcp",
			null,
			"docs.gateway.installation.example",
		],
	])(
		"signs in over the selected binding for %s",
		async (endpoint, service, label, host) => {
			const cms = vi.fn(
				async (_request: Request) => new Response(null, { status: 401 }),
			);
			const mcp = vi.fn(cms.getMockImplementation()!);
			const publicFetch = vi.fn();
			vi.stubGlobal("fetch", publicFetch);
			const fetchFn = createCatalogScanFetch(
				endpoint,
				{
					...(endpoint.includes(".tedix.dev") ? {} : hostSettings),
					PLATFORM_SERVICE_TOKEN: token,
					CMS: { fetch: cms },
					MCP_SERVICE: { fetch: mcp },
				},
				async () => "published-site",
			);
			await connectMcpServer(endpoint, { fetchFn });
			const selected = service === "cms" ? cms : mcp;
			expect(selected).toHaveBeenCalled();
			for (const [request] of selected.mock.calls) {
				expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
				expect(request.headers.get("X-Service-Binding")).toBe("true");
				expect(request.headers.has("X-Tedix-Connection-Label")).toBe(false);
				expect(request.headers.get("X-Tedix-CMS-Site")).toBe(label);
				expect(request.headers.get("X-Tedix-Host")).toBe(host);
				expect(request.headers.get("X-Tedix-Delegated-Scope")).toBeNull();
				expect(request.headers.get("X-Tedix-Actor-Type")).toBeNull();
				expect(request.headers.get("X-Tedix-Actor-Id")).toBeNull();
			}
			expect(service === "cms" ? mcp : cms).not.toHaveBeenCalled();
			expect(publicFetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		"https://vendor.example/mcp",
		"https://builder.installation.example.vendor.example/mcp",
		"https://vendor.example/mcp?host=builder.installation.example",
		"https://notgateway.installation.example/mcp",
		"https://deep.docs.gateway.installation.example/mcp",
		"https://docs.gateway.installation.example.vendor.example/mcp",
		"https://store.cms.installation.example.vendor.example/mcp",
		"https://builder.tedix.dev/mcp",
		"http://builder.installation.example/mcp",
		"https://builder.installation.example:8443/mcp",
		"https://builder.installation.example/other",
	])(
		"never presents the platform token on public transport to %s",
		async (endpoint) => {
			const publicFetch = vi.fn(
				async (_url: string, _init?: RequestInit) =>
					new Response(null, { status: 401 }),
			);
			vi.stubGlobal("fetch", publicFetch);
			const boundFetch = vi.fn();
			await connectMcpServer(endpoint, {
				fetchFn: createCatalogScanFetch(endpoint, {
					...hostSettings,
					CMS: { fetch: boundFetch },
					MCP_SERVICE: { fetch: boundFetch },
				}),
				headers: externalCatalogScanHeaders(
					{ authorization: `bearer ${token}` },
					token,
				),
			});
			expect(publicFetch).toHaveBeenCalled();
			for (const [, init] of publicFetch.mock.calls) {
				const headers = new Headers(init?.headers);
				expect(headers.get("Authorization")).toBeNull();
				expect(headers.get("X-Service-Binding")).toBeNull();
			}
			expect(boundFetch).not.toHaveBeenCalled();
		},
	);

	it("pins the original endpoint and leaves redirects un-followed", async () => {
		const endpoint = "https://builder.installation.example/mcp?org=sample";
		const binding = vi.fn(
			async (_request: Request) =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://vendor.example/mcp" },
				}),
		);
		const fetch = createCatalogScanFetch(endpoint, {
			...hostSettings,
			CMS: { fetch: binding },
		})!;
		expect((await fetch(endpoint, { redirect: "follow" })).status).toBe(302);
		expect(binding.mock.calls[0]?.[0].redirect).toBe("manual");
		await expect(fetch("https://vendor.example/mcp")).rejects.toThrow(
			"endpoint changed",
		);
		await expect(
			fetch("https://builder.installation.example/mcp?org=other"),
		).rejects.toThrow("endpoint changed");
		expect(binding).toHaveBeenCalledOnce();
	});

	it("reports a missing CMS site as not configured, not an unsupported server", async () => {
		const endpoint = "https://builder.tedix.dev/mcp";
		const binding = vi.fn();
		const result = await connectMcpServer(endpoint, {
			fetchFn: createCatalogScanFetch(
				endpoint,
				{
					PLATFORM_SERVICE_TOKEN: token,
					CMS: { fetch: binding },
				},
				async () => undefined,
			),
		});
		expect(result).toMatchObject({
			success: false,
			requiresAuth: false,
			errorCode: "NOT_CONFIGURED",
			error: "Catalog builder scan requires an active CMS site",
		});
		expect(result.error).not.toContain("Unsupported MCP server");
		expect(binding).not.toHaveBeenCalled();

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const scan = await scanApp(
			{ PLATFORM_SERVICE_TOKEN: token } as CloudflareEnv,
			{
				id: "app_cms",
				name: "CMS",
				baseUrl: null,
				mcpEndpointNormalized: endpoint,
				mcpEndpointHash: "hash",
				toolSource: "upstream_mcp",
			},
			1000,
			createCatalogScanFetch(
				endpoint,
				{ PLATFORM_SERVICE_TOKEN: token, CMS: { fetch: binding } },
				async () => undefined,
			),
		);
		expect(scan.skipped).toBeDefined();
		expect(scan.status).not.toBe("unhealthy");
		const logged = log.mock.calls.flat().join("\n");
		expect(logged).toContain("[MCP Scan] Skipped: CMS");
		expect(logged).not.toContain("Unsupported MCP server");
		log.mockRestore();
	});

	it("fails closed when the service binding is unavailable", async () => {
		const endpoint = "https://builder.installation.example/mcp";
		const publicFetch = vi.fn();
		vi.stubGlobal("fetch", publicFetch);
		const fetch = createCatalogScanFetch(endpoint, hostSettings)!;
		await expect(fetch(endpoint)).rejects.toThrow(
			"binding or platform sign-in is unavailable",
		);
		expect(publicFetch).not.toHaveBeenCalled();
	});
});
