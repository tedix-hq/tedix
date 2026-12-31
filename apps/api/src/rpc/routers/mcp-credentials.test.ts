import { RPCHandler } from "@orpc/server/fetch";
import { validateToken } from "@tedix/auth/jwt";
import { TokenValidationError } from "@tedix/auth/jwt-errors";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	delegatedMcpScopes,
	matchesPersistedHomeDelegation,
} from "./mcp-credential-delegation";
import { getMcpBaseDomain } from "./mcp-credential-server-target";
import { listServers, resolve } from "./mcp-credentials";
import { appHasAihMcpResource } from "../../services/tedi-mcp-access";

vi.mock("@tedix/auth/jwt", { spy: true });

vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediById: async (_db: unknown, id: string) => ({
		id,
		organizationId: "org-a",
		descopeUserId: "user-a",
	}),
}));
vi.mock("@tedix/db/queries/tedi-slug-lookups", () => ({
	getTediByGlobalSlug: async () => {
		throw new Error("D1_ERROR: database unavailable");
	},
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppsByOrganization: async () => [
		{
			id: "app-a",
			slug: "calendar",
			metadata: {
				mcpConfig: {
					descopeResourceId: "local-calendar",
					assignmentConfig: { mode: "profile-default" },
				},
			},
		},
		{ id: "app-b", slug: "unassigned", metadata: { mcpConfig: {} } },
	],
	getAppByUniqueSlug: async () => {
		throw new Error("D1_ERROR: database unavailable");
	},
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: {
			fga: {
				check: async () => {
					throw new SyntaxError("Unexpected token '<'");
				},
			},
		},
	}),
}));

it.each([
	["KEYS_UNAVAILABLE", 503, "SERVICE_UNAVAILABLE"],
	["MISSING_PROJECT_ID", 503, "SERVICE_UNAVAILABLE"],
	["SIGNATURE_INVALID", 401, "UNAUTHORIZED"],
] as const)(
	"answers %s with HTTP %i without exposing validator details",
	async (validationCode, status, code) => {
		const detail = "Internal validator detail";
		vi.mocked(validateToken).mockRejectedValueOnce(
			new TokenValidationError(detail, validationCode),
		);
		const handler = new RPCHandler({ mcpCredentials: { listServers } });
		const request = new Request(
			"https://api.example.test/rpc/mcpCredentials/listServers",
			{
				method: "POST",
				headers: {
					Authorization: "Bearer eyJfixture",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ json: { tediId: "tedi-a" } }),
			},
		);
		const { response } = await handler.handle(request, {
			prefix: "/rpc",
			context: { headers: request.headers, env: {}, db: {} } as BaseContext,
		});

		expect(response?.status).toBe(status);
		const body = await response!.text();
		expect(JSON.parse(body)).toMatchObject({ json: { code } });
		expect(body).not.toContain(detail);
	},
);

it("returns a retryable 503 when Descope sends HTML during server discovery", async () => {
	const handler = new RPCHandler({ mcpCredentials: { listServers } });
	const { response } = await handler.handle(
		new Request("https://api.example.test/rpc/mcpCredentials/listServers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json: { tediId: "tedi-a" } }),
		}),
		{
			prefix: "/rpc",
			context: {
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Id": "tedi-a",
				}),
				organizationId: "org-a",
				env: { DESCOPE_MANAGEMENT_KEY: "test" },
				db: {},
			} as BaseContext,
		},
	);
	expect(response?.status).toBe(503);
	await expect(response!.json()).resolves.toMatchObject({
		json: { code: "SERVICE_UNAVAILABLE" },
	});
});

const resolveTediId = "00000000-0000-4000-8000-00000000000a";

it.each([
	"https://calendar.mcp.tedix.dev/mcp",
	"https://peer.tedi.tedix.dev/mcp",
])(
	"returns a retryable 503 instead of empty headers when looking up %s fails",
	async (serverUrl) => {
		const handler = new RPCHandler({ mcpCredentials: { resolve } });
		const { response } = await handler.handle(
			new Request("https://api.example.test/rpc/mcpCredentials/resolve", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { tediId: resolveTediId, serverUrl } }),
			}),
			{
				prefix: "/rpc",
				context: {
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": resolveTediId,
					}),
					organizationId: "org-a",
					env: {},
					db: {},
				} as BaseContext,
			},
		);
		expect(response?.status).toBe(503);
		await expect(response!.json()).resolves.toMatchObject({
			json: { code: "SERVICE_UNAVAILABLE" },
		});
	},
);

const tuple = { tediId: "tedi-cto", runId: "child-run", workItemId: "work-1" };

it("gives a tedi in a local copy only its assigned apps, and a supervised child nothing", async () => {
	const handler = new RPCHandler({ mcpCredentials: { resolve } });
	const resolveFor = async (slug: string, delegatedTurn?: object) => {
		const { response } = await handler.handle(
			new Request("https://api.example.test/rpc/mcpCredentials/resolve", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					json: {
						tediId: resolveTediId,
						serverUrl: `http://${slug}.mcp.localhost:3000/mcp`,
						delegatedTurn,
					},
				}),
			}),
			{
				prefix: "/rpc",
				context: {
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": resolveTediId,
					}),
					organizationId: "org-a",
					env: {
						ENVIRONMENT: "development",
						DESCOPE_PROJECT_ID: "local-development-disabled",
						TEDIX_LOCAL_DEMO_ENABLED: "true",
						TEDIX_LOCAL_TEDI_KEY: "key-of-this-start",
						MCP_URL: "http://localhost:3000",
					},
					db: {},
				} as unknown as BaseContext,
			},
		);
		return (await response!.json()) as { json: { headers?: object } };
	};

	expect((await resolveFor("calendar")).json).toMatchObject({
		appSlug: "calendar",
		headers: { Authorization: expect.stringMatching(/^Bearer ey/) },
	});
	expect((await resolveFor("unassigned")).json.headers).toEqual({});
	const supervised = await resolveFor("calendar", {
		runId: "child-run",
		homeRunId: "home-run",
		workItemId: resolveTediId,
	});
	expect(supervised.json.headers ?? {}).toEqual({});
});

describe("delegated MCP credential issuer fence", () => {
	it("retains only Work read from an admin tedi profile", () => {
		const scopes = delegatedMcpScopes("org_admin");
		expect(scopes).toContain("mcp:work.read");
		expect(scopes).not.toContain("mcp:work.write");
		expect(scopes).not.toContain("mcp:work.admin");
		expect(scopes).not.toContain("platform:admin");
	});
	it("keeps the profile's Work writes only when the tool policy allows delegated Work writes", () => {
		const scopes = delegatedMcpScopes("org_admin", { delegatedWork: "write" });
		expect(scopes).toContain("mcp:work.write");
		expect(scopes).toContain("mcp:work.admin");
		expect(
			delegatedMcpScopes("org_admin", { delegatedWork: "read" }),
		).not.toContain("mcp:work.write");
	});
	it("retains explicit platform authority only from the existing platform admin profile", () => {
		const scopes = delegatedMcpScopes("platform_admin");
		expect(scopes).toContain("platform:admin");
		expect(scopes).toContain("mcp:work.read");
		expect(scopes).not.toContain("mcp:work.write");
		expect(scopes).not.toContain("mcp:work.admin");
		expect(scopes).not.toContain("*");
		expect(scopes).not.toContain("mcp:*");
	});

	it.each(["standard", undefined, null, "unrecognized"])(
		"does not grant platform authority to profile %s",
		(profile) => {
			expect(delegatedMcpScopes(profile)).not.toContain("platform:admin");
		},
	);
	it("accepts an active direct Home dispatch only for its exact child and Work Item", () => {
		const row = {
			status: "running",
			delegatedTediId: tuple.tediId,
			childRunId: tuple.runId,
			metadata: { workItemId: tuple.workItemId },
		};
		expect(matchesPersistedHomeDelegation(row, tuple)).toBe(true);
		expect(
			matchesPersistedHomeDelegation(row, { ...tuple, workItemId: "other" }),
		).toBe(false);
		expect(
			matchesPersistedHomeDelegation({ ...row, status: "completed" }, tuple),
		).toBe(false);
	});

	it("accepts a planned assignment without requiring the child to own the Work Attempt", () => {
		const row = {
			status: "waiting",
			delegatedTediId: null,
			childRunId: null,
			metadata: {
				homePlan: {
					assignments: [
						{
							ownerTediId: tuple.tediId,
							childRunId: tuple.runId,
							workItemId: tuple.workItemId,
							status: "queued",
							dispatchedAt: "2026-09-23T12:00:00.000Z",
						},
					],
				},
			},
		};
		expect(matchesPersistedHomeDelegation(row, tuple)).toBe(true);
		const assignment = row.metadata.homePlan.assignments[0];
		const withCanceledSibling = {
			...row,
			metadata: {
				homePlan: {
					assignments: [
						assignment,
						{
							...assignment,
							childRunId: "canceled-child",
							workItemId: "canceled-work",
							status: "canceled",
						},
					],
				},
			},
		};
		expect(matchesPersistedHomeDelegation(withCanceledSibling, tuple)).toBe(
			true,
		);
		expect(
			matchesPersistedHomeDelegation(withCanceledSibling, {
				...tuple,
				runId: "canceled-child",
				workItemId: "canceled-work",
			}),
		).toBe(false);
		for (const status of [
			"proposed",
			"approved",
			"failed",
			"canceled",
			"completed",
		]) {
			expect(
				matchesPersistedHomeDelegation(
					{
						...row,
						metadata: {
							homePlan: { assignments: [{ ...assignment, status }] },
						},
					},
					tuple,
				),
			).toBe(false);
		}
		expect(
			matchesPersistedHomeDelegation(
				{
					...row,
					metadata: {
						homePlan: { assignments: [{ ...assignment, dispatchedAt: null }] },
					},
				},
				tuple,
			),
		).toBe(false);
		expect(
			matchesPersistedHomeDelegation(row, { ...tuple, tediId: "other" }),
		).toBe(false);
		expect(
			matchesPersistedHomeDelegation(
				{ ...row, metadata: { homePlan: { assignments: [] } } },
				tuple,
			),
		).toBe(false);
	});
});

describe("appHasAihMcpResource", () => {
	it("lists only apps resolve() can mint an AIH credential for", () => {
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: "res_1" } },
			}),
		).toBe(true);
		// Catalog connection-provider proxies and aggregate surfaces carry FGA
		// assignments but no standalone Descope resource; listing them makes
		// every connect fail with missing_descope_aih_resource.
		expect(appHasAihMcpResource({ metadata: { mcpConfig: {} } })).toBe(false);
		expect(appHasAihMcpResource({ metadata: null })).toBe(false);
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: "" } },
			}),
		).toBe(false);
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: "   " } },
			}),
		).toBe(false);
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: 42 } },
			}),
		).toBe(false);
	});
});

describe("getMcpBaseDomain", () => {
	it("derives the base domain from the configured MCP_URL", () => {
		expect(
			getMcpBaseDomain({
				ENVIRONMENT: "production",
				MCP_URL: "https://mcp.example.com",
			}),
		).toBe("example.com");
	});
	it("falls back to the platform default when MCP_URL has no usable host", () => {
		expect(
			getMcpBaseDomain({
				ENVIRONMENT: "production",
				MCP_URL: "http://localhost:3000",
			}),
		).toBe("tedix.dev");
		expect(
			getMcpBaseDomain({ ENVIRONMENT: "production", MCP_URL: "not a url" }),
		).toBe("tedix.dev");
	});
});
