import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { mcpHealthContractRouter } from "./mcp-health";
import {
	resolveAuthToken,
	resolveHealthProbeApp,
	resolveProbeAuth,
} from "./mcp-health-auth";
import { credentialLookupUnavailableResult } from "./mcp-health-diagnostics";
import { runHealthChecks } from "./mcp-health-probe";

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
			message: "MCP health checks are not available in this environment",
		});
	});
});

describe("resolveHealthProbeApp", () => {
	it("resolves user probes inside the caller organization", async () => {
		const global = async () => ({ id: "wrong-org" }) as never;
		const forOrganization = async (
			_db: BaseContext["db"],
			slug: string,
			organizationId: string,
		) => ({ id: "installed", slug, organizationId }) as never;
		const listForOrganization = async () => [];
		const context = {
			authType: "user",
			organizationId: "org-acme",
			db: {},
		} as BaseContext;

		await expect(
			resolveHealthProbeApp(context, "initech", {
				global,
				forOrganization,
				listForOrganization,
			}),
		).resolves.toMatchObject({
			id: "installed",
			slug: "initech",
			organizationId: "org-acme",
		});
	});

	it("resolves a catalog source reference to its tenant-installed proxy", async () => {
		const context = {
			authType: "user",
			organizationId: "org-acme",
			db: {},
		} as BaseContext;

		await expect(
			resolveHealthProbeApp(context, "initech", {
				global: async () => null,
				forOrganization: async () => null,
				listForOrganization: async () =>
					[
						{
							id: "installed",
							slug: "initech-acme",
							organizationId: "org-acme",
							metadata: {
								mcpConfig: { aggregateApps: [{ slug: "initech" }] },
							},
						},
					] as never,
			}),
		).resolves.toMatchObject({ id: "installed", slug: "initech-acme" });
	});

	it("keeps platform probes on global app discovery", async () => {
		const global = async (_db: BaseContext["db"], slug: string) =>
			({ id: "platform", slug }) as never;
		const forOrganization = async () => ({ id: "wrong" }) as never;
		const listForOrganization = async () => [];
		const context = {
			authType: "service-binding",
			organizationId: null,
			db: {},
		} as BaseContext;

		await expect(
			resolveHealthProbeApp(context, "tedix", {
				global,
				forOrganization,
				listForOrganization,
			}),
		).resolves.toMatchObject({ id: "platform", slug: "tedix" });
	});
});

describe("runHealthChecks", () => {
	it("uses only stateless MCP 2026 requests for Tedix app probes", async () => {
		const requests: Array<{
			headers: Headers;
			method: string;
			params: Record<string, unknown>;
		}> = [];
		const fetcher = {
			fetch: async (requestOrUrl: Request | string, init?: RequestInit) => {
				const request =
					requestOrUrl instanceof Request
						? requestOrUrl
						: new Request(requestOrUrl, init);
				const body = (await request.json()) as {
					id: number;
					method: string;
					params?: Record<string, unknown>;
				};
				requests.push({
					headers: request.headers,
					method: body.method,
					params: body.params ?? {},
				});
				const result = (() => {
					switch (body.method) {
						case "server/discover":
							return {
								resultType: "complete",
								supportedVersions: ["2026-07-28"],
								capabilities: { extensions: {} },
							};
						case "tools/list":
							return {
								resultType: "complete",
								tools: [{ name: "get_info", inputSchema: { type: "object" } }],
								ttlMs: 60_000,
								cacheScope: "private",
							};
						case "resources/list":
							return {
								resultType: "complete",
								resources: [],
								ttlMs: 60_000,
								cacheScope: "private",
							};
						case "resources/templates/list":
							return {
								resultType: "complete",
								resourceTemplates: [],
								ttlMs: 60_000,
								cacheScope: "private",
							};
						default:
							return undefined;
					}
				})();
				if (body.method === "resources/read") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32602, message: "missing resource" },
					});
				}
				return Response.json({ jsonrpc: "2.0", id: body.id, result });
			},
		} as unknown as Fetcher;

		const checks = await runHealthChecks(
			"https://mcp.tedix.dev/mcp",
			"example.mcp.tedix.dev",
			{},
			fetcher,
		);

		expect(checks.every((check) => check.passed)).toBe(true);
		expect(checks.find((check) => check.name === "list-tools")?.data).toEqual({
			toolCount: 1,
		});
		expect(requests.some((request) => request.method === "initialize")).toBe(
			false,
		);
		for (const request of requests) {
			expect(request.headers.get("mcp-protocol-version")).toBe("2026-07-28");
			expect(request.headers.get("mcp-method")).toBe(request.method);
			expect(
				(request.params._meta as Record<string, unknown>)[
					"io.modelcontextprotocol/protocolVersion"
				],
			).toBe("2026-07-28");
		}
		const missing = requests.find(
			(request) => request.method === "resources/read",
		);
		expect(missing?.headers.get("mcp-name")).toContain(
			"missing-protocol-probe",
		);
	});

	it("fails list-resources when resources/list has no cache hint", async () => {
		const fetcher = {
			fetch: async (requestOrUrl: Request | string, init?: RequestInit) => {
				const request =
					requestOrUrl instanceof Request
						? requestOrUrl
						: new Request(requestOrUrl, init);
				const body = (await request.json()) as { id: number; method: string };
				const hint = { ttlMs: 60_000, cacheScope: "private" };
				const result =
					body.method === "server/discover"
						? {
								resultType: "complete",
								supportedVersions: ["2026-07-28"],
								capabilities: { extensions: {} },
							}
						: body.method === "tools/list"
							? {
									resultType: "complete",
									tools: [
										{ name: "get_info", inputSchema: { type: "object" } },
									],
									...hint,
								}
							: body.method === "resources/list"
								? { resultType: "complete", resources: [] }
								: { resultType: "complete", ...hint };
				return Response.json({ jsonrpc: "2.0", id: body.id, result });
			},
		} as unknown as Fetcher;

		const checks = await runHealthChecks(
			"https://mcp.tedix.dev/mcp",
			"example.mcp.tedix.dev",
			{},
			fetcher,
		);

		const check = checks.find((c) => c.name === "list-resources");
		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain("resources/list");
		expect(check?.detail).toContain("ttlMs");
	});
});

describe("resolveAuthToken", () => {
	it("reports a rejecting tenant token lookup as unavailable instead of probing without credentials", async () => {
		const context = { db: {}, env: {} } as BaseContext;
		let userLookups = 0;
		const credential = await resolveAuthToken(
			context,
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
		if (credential.status !== "unavailable") return;
		expect(
			credentialLookupUnavailableResult(
				"initech",
				"initech.mcp.example.test",
				credential.detail,
			),
		).toMatchObject({
			status: "unavailable",
			allPassed: false,
			checks: [
				{
					name: "credential-lookup",
					passed: false,
					detail: "credential lookup unavailable: Descope returned 503",
				},
			],
		});
	});
});

describe("resolveProbeAuth", () => {
	const member = {
		authType: "user",
		organizationId: "org-acme",
		db: {},
		env: {},
	} as BaseContext;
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
	const tokenLookup = (calls: string[]) => ({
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
	});
	const unprotectedApp = {
		organizationId: "org-acme",
		metadata: { mcpConfig: { authMode: "public" } },
	};
	const protectedApp = { organizationId: "org-acme", metadata: {} };

	it.each([
		["connection", unprotectedApp],
		["auto", unprotectedApp],
		["auto", protectedApp],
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
					{ tedi: tediLookup, tokens: tokenLookup(calls) },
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
				{ tedi: tediLookup, tokens: tokenLookup(calls) },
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
			{ tedi: tediLookup, tokens: tokenLookup([]) },
		);
		expect(result.authHeaders).toMatchObject({
			"X-Tedix-Org-Id": "org-acme",
			"X-Tedix-Tedi-Id": ownTedi.id,
		});
	});
});
