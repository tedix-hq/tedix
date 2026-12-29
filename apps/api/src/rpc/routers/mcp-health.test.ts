import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { mcpHealthContractRouter } from "./mcp-health";
import { resolveHealthProbeApp, resolveProbeAuth } from "./mcp-health-auth";
import { checkedProbeResult } from "./mcp-health-diagnostics";
import { runHealthChecks } from "./mcp-health-probe";
import { resolveAuthToken } from "./mcp-health-token-lookup";

const member = {
	authType: "user",
	organizationId: "org-acme",
	db: {},
	env: {},
} as BaseContext;

describe("mcpHealth.run", () => {
	it("returns SERVICE_UNAVAILABLE when MCP_URL is unset", async () => {
		const context = {
			authType: "user",
			env: { DB: {}, TEDIX_FLEET_AUTHORITY_MODE: "co-located" },
			headers: new Headers(),
			organizationId: "org-acme",
			user: { sub: "operator", permissions: ["apps:read"] },
		} as unknown as BaseContext;
		const client = createRouterClient(mcpHealthContractRouter, { context });

		await expect(client.run({ appSlug: "sample" })).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});

describe("resolveHealthProbeApp", () => {
	const lookup = {
		global: async (_db: BaseContext["db"], slug: string) =>
			({ id: "platform", slug }) as never,
		forOrganization: async (
			_db: BaseContext["db"],
			slug: string,
			organizationId: string,
		) =>
			(slug === "initech"
				? { id: "installed", slug, organizationId }
				: null) as never,
		listForOrganization: async () =>
			[
				{
					id: "proxy",
					slug: "globex-acme",
					organizationId: "org-acme",
					metadata: { mcpConfig: { aggregateApps: [{ slug: "globex" }] } },
				},
			] as never,
	};

	it("resolves user probes inside the caller organization", async () => {
		await expect(
			resolveHealthProbeApp(member, "initech", lookup),
		).resolves.toMatchObject({ id: "installed", organizationId: "org-acme" });
	});

	it("resolves a catalog source reference to its tenant-installed proxy", async () => {
		await expect(
			resolveHealthProbeApp(member, "globex", lookup),
		).resolves.toMatchObject({ id: "proxy", slug: "globex-acme" });
	});

	it("keeps platform probes on global app discovery", async () => {
		const platform = {
			authType: "service-binding",
			organizationId: null,
			db: {},
		} as BaseContext;
		await expect(
			resolveHealthProbeApp(platform, "initech", lookup),
		).resolves.toMatchObject({ id: "platform" });
	});
});

describe("runHealthChecks", () => {
	const hint = { ttlMs: 60_000, cacheScope: "private" };
	const results: Record<string, unknown> = {
		"server/discover": {
			supportedVersions: ["2026-07-28"],
			capabilities: { extensions: {} },
		},
		"tools/list": {
			tools: [{ name: "get_info", inputSchema: { type: "object" } }],
			...hint,
		},
		"resources/list": { resources: [], ...hint },
		"resources/templates/list": { resourceTemplates: [], ...hint },
	};
	type Seen = {
		headers: Headers;
		method: string;
		params: { _meta?: Record<string, unknown>; cursor?: string };
	};
	const fakeMcp = (seen: Seen[], overrides: Record<string, unknown> = {}) =>
		({
			fetch: async (requestOrUrl: Request | string, init?: RequestInit) => {
				const request = new Request(requestOrUrl, init);
				const body = (await request.json()) as Seen & { id: number };
				seen.push({
					...body,
					headers: request.headers,
					params: body.params ?? {},
				});
				if (body.method === "resources/read") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32602, message: "missing resource" },
					});
				}
				const override = overrides[body.method];
				const result =
					typeof override === "function"
						? override(body.params)
						: (override ?? results[body.method]);
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: { resultType: "complete", ...(result as object) },
				});
			},
		}) as unknown as Fetcher;
	const probe = (fetcher: Fetcher) =>
		runHealthChecks(
			"https://mcp.tedix.dev/mcp",
			"example.mcp.tedix.dev",
			{},
			fetcher,
		);

	it("returns live names across pages with the same count as Test connection", async () => {
		const seen: Seen[] = [];
		const checks = await runHealthChecks(
			"https://mcp.tedix.dev/mcp",
			"example.mcp.tedix.dev",
			{ inventoryPrefix: "docs__" },
			fakeMcp(seen, {
				"tools/list": ({ cursor }: Seen["params"]) => ({
					...hint,
					tools: [
						{
							name: cursor ? "home__list" : "docs_extra__search",
							inputSchema: { type: "object" },
						},
						{
							name: cursor ? "docs__publish" : "docs__search",
							inputSchema: { type: "object" },
							annotations: { readOnlyHint: !cursor },
						},
					],
					...(cursor ? {} : { nextCursor: "next" }),
				}),
			}),
		);
		expect(
			checkedProbeResult("example", "example.mcp.tedix.dev", checks, 0),
		).toMatchObject({
			allPassed: true,
			toolCount: 2,
			inventory: {
				tools: [
					{ name: "docs__search", readOnly: true },
					{ name: "docs__publish", readOnly: false },
				],
				truncated: false,
			},
		});
		expect(
			seen
				.filter((request) => request.method === "tools/list")
				.map((request) => request.params.cursor),
		).toEqual([undefined, "next"]);
	});

	it("uses only stateless MCP 2026 requests for Tedix app probes", async () => {
		const seen: Seen[] = [];
		const checks = await probe(fakeMcp(seen));

		expect(checks.every((check) => check.passed)).toBe(true);
		expect(seen.some((request) => request.method === "initialize")).toBe(false);
		for (const request of seen) {
			expect(request.headers.get("mcp-protocol-version")).toBe("2026-07-28");
			expect(request.headers.get("mcp-method")).toBe(request.method);
			expect(
				request.params._meta?.["io.modelcontextprotocol/protocolVersion"],
			).toBe("2026-07-28");
		}
		expect(
			seen
				.find((request) => request.method === "resources/read")
				?.headers.get("mcp-name"),
		).toContain("missing-protocol-probe");
	});

	it("fails list-resources when resources/list has no cache hint", async () => {
		const checks = await probe(
			fakeMcp([], { "resources/list": { resources: [] } }),
		);

		const check = checks.find((c) => c.name === "list-resources");
		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain("ttlMs");
	});
});

describe("resolveAuthToken", () => {
	it("reports a rejecting tenant token lookup as unavailable instead of probing without credentials", async () => {
		let userLookups = 0;
		const credential = await resolveAuthToken(
			member,
			{ organizationId: "org-acme", ownerUserId: "user-1" },
			"initech",
			"tenant",
			{
				getOrganization: async () =>
					({ id: "org-acme", descopeTenantId: "tenant-acme" }) as never,
				fetchTenantToken: async () => {
					throw new Error("Descope returned 503");
				},
				fetchUserToken: async () => {
					userLookups += 1;
					return null;
				},
			},
		);

		expect(credential).toEqual({
			status: "unavailable",
			detail: "credential lookup unavailable: Descope returned 503",
		});
		expect(userLookups).toBe(0);
	});
});

describe("resolveProbeAuth", () => {
	const ownTedi = {
		id: "tedi-acme",
		organizationId: "org-acme",
		ownerUserId: "user-acme",
	};
	const tediLookup = {
		global: async () => ({ id: "tedi-globex", organizationId: "org-globex" }),
		forOrganization: async (
			_db: BaseContext["db"],
			id: string,
			organizationId: string,
		) =>
			id === ownTedi.id && organizationId === ownTedi.organizationId
				? ownTedi
				: undefined,
	} as never;
	const lookups = (calls: string[]) => ({
		tedi: tediLookup,
		tokens: {
			getOrganization: async (_db: unknown, id: string) =>
				({ id, descopeTenantId: `tenant-${id}` }) as never,
			fetchTenantToken: async (connectionId: string, tenantId: string) => {
				calls.push(`tenant:${connectionId}:${tenantId}`);
				return { accessToken: "token-acme" } as never;
			},
			fetchUserToken: async (connectionId: string, userId: string) => {
				calls.push(`user:${connectionId}:${userId}`);
				return null;
			},
		},
	});
	const unprotectedApp = {
		organizationId: "org-acme",
		metadata: { mcpConfig: { authMode: "public" } },
	};
	const protectedApp = { organizationId: "org-acme", metadata: {} };

	it.each([
		["connection", unprotectedApp],
		["service", protectedApp],
	] as const)(
		"rejects another organization's tedi for %s probes before any credential use",
		async (authStrategy, app) => {
			const calls: string[] = [];
			await expect(
				resolveProbeAuth(
					member,
					{ authStrategy, connectionId: "notion", tediId: "tedi-globex" },
					app,
					lookups(calls),
				),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(calls).toEqual([]);
		},
	);

	it("probes with an own-organization tedi's tenant token", async () => {
		const calls: string[] = [];
		await expect(
			resolveProbeAuth(
				member,
				{
					authStrategy: "connection",
					connectionId: "notion",
					tediId: ownTedi.id,
				},
				unprotectedApp,
				lookups(calls),
			),
		).resolves.toEqual({
			credential: { status: "resolved", token: "token-acme" },
		});
		expect(calls).toEqual(["tenant:notion:tenant-org-acme"]);
	});

	it("forwards an own-organization tedi on service probes", async () => {
		const result = await resolveProbeAuth(
			member,
			{ authStrategy: "auto", tediId: ownTedi.id },
			protectedApp,
			lookups([]),
		);
		expect(result.authHeaders).toMatchObject({
			"X-Tedix-Org-Id": "org-acme",
			"X-Tedix-Tedi-Id": ownTedi.id,
		});
	});
});
