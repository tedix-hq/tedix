import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getAppById: vi.fn(),
	isAggregateSourceAllowed: vi.fn(),
	getAppBySlugForOrg: vi.fn(),
	getAppByUniqueSlug: vi.fn(),
	getAggregateAppLinkTargets: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAppById: mocks.getAppById,
	};
});

vi.mock("@tedix/db/queries/app-aggregate-sources", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		isAggregateSourceAllowed: mocks.isAggregateSourceAllowed,
	};
});

vi.mock("@tedix/db/queries/apps", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAppBySlugForOrg: mocks.getAppBySlugForOrg,
		getAppByUniqueSlug: mocks.getAppByUniqueSlug,
	};
});

vi.mock("@tedix/db/queries/aggregate-app-links", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAggregateAppLinkTargets: mocks.getAggregateAppLinkTargets,
	};
});

import { linkAggregateAppEntries } from "./apps-aggregate-links";
import { assertTenantMcpConfigAllowed } from "./apps-mcp-config-policy";

const CALLER_ORG = "org-caller";
const TEDIX_ORG = "org-tedix-uuid";
const OTHER_ORG = "org-other";

const UNAVAILABLE_APP_ERROR = {
	code: "BAD_REQUEST",
	message: "aggregateApps references an unavailable app.",
};

const db = {} as BaseContext["db"];

/** Tenant (non-platform) context: no platform scopes anywhere. */
const tenantCtx = (): BaseContext =>
	({ authType: "user", user: { sub: "u1" } }) as unknown as BaseContext;

/** Platform principal via a platform:admin API key. */
const platformCtx = (): BaseContext =>
	({
		authType: "apikey",
		apiKey: { scopes: ["platform:admin"] },
	}) as BaseContext;

beforeEach(() => {
	mocks.getAppById.mockReset();
	mocks.isAggregateSourceAllowed.mockReset().mockResolvedValue(false);
	mocks.getAppBySlugForOrg.mockReset().mockResolvedValue(null);
	mocks.getAppByUniqueSlug.mockReset().mockResolvedValue(null);
	mocks.getAggregateAppLinkTargets.mockReset();
});

describe("linkAggregateAppEntries", () => {
	const APP_ID = "40000000-0000-4000-8000-000000000001";

	it("refreshes the stored slug from the app the id names", async () => {
		mocks.getAggregateAppLinkTargets.mockResolvedValue([
			{ id: APP_ID, slug: "acme-mail", organizationId: CALLER_ORG },
		]);
		await expect(
			linkAggregateAppEntries(db, [
				{ appId: APP_ID, slug: "old-name", prefix: "mail" },
			]),
		).resolves.toEqual([{ appId: APP_ID, slug: "acme-mail", prefix: "mail" }]);
	});

	it("rejects an entry without an app id or naming an unknown one", async () => {
		mocks.getAggregateAppLinkTargets.mockResolvedValue([]);
		await expect(
			linkAggregateAppEntries(db, [{ slug: "acme-mail" }]),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			linkAggregateAppEntries(db, [{ appId: APP_ID, slug: "acme-mail" }]),
		).rejects.toMatchObject(UNAVAILABLE_APP_ERROR);
	});
});

describe("assertTenantMcpConfigAllowed", () => {
	it("requires connection administration to publish a Poppy credential allowance", async () => {
		const mcpConfig = {
			poppyConnection: {
				providerId: "example",
				mcpServerUrl: "https://provider.example/mcp",
				tools: { search_products: "search" },
			},
		};
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, { mcpConfig }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			assertTenantMcpConfigAllowed(
				db,
				{
					authType: "service-binding",
					serviceBindingAuthorization: {
						source: "mcp-tool",
						toolId: "update_app",
					},
					tediScopes: ["apps:write"],
				} as BaseContext,
				CALLER_ORG,
				{ mcpConfig },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			assertTenantMcpConfigAllowed(
				db,
				{
					authType: "apikey",
					apiKey: { scopes: ["connections.admin"] },
				} as BaseContext,
				CALLER_ORG,
				{ mcpConfig },
			),
		).resolves.toBeUndefined();
	});

	it("rejects tenant-set platform-managed mcpConfig keys", async () => {
		for (const key of [
			"inactiveAggregateApps",
			"forwardedQueryParams",
			"connectionProviderId",
			"descopeResourceId",
			"upstreamMcpUrl",
		]) {
			await expect(
				assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, {
					mcpConfig: { [key]: "x" },
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});

	it("allows aggregateApps that reference an app in the caller's own org", async () => {
		mocks.getAppBySlugForOrg.mockResolvedValue({
			id: "app-1",
			slug: "mine",
			organizationId: CALLER_ORG,
		});
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, {
				aggregateApps: [{ slug: "mine" }],
			}),
		).resolves.toBeUndefined();
	});

	it("allows aggregateApps covered by an installation or provider grant", async () => {
		mocks.isAggregateSourceAllowed.mockResolvedValue(true);
		mocks.getAppByUniqueSlug.mockResolvedValue({
			id: "app-fc",
			slug: "firecrawl-tedix",
			organizationId: TEDIX_ORG,
		});
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, {
				aggregateApps: [{ slug: "firecrawl-tedix" }],
			}),
		).resolves.toBeUndefined();
	});

	it("rejects aggregateApps that reference another tenant's app", async () => {
		mocks.getAppByUniqueSlug.mockResolvedValue({
			id: "app-x",
			slug: "victim",
			organizationId: OTHER_ORG,
		});
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, {
				aggregateApps: [{ slug: "victim" }],
			}),
		).rejects.toMatchObject(UNAVAILABLE_APP_ERROR);
	});

	it("checks an entry's appId, not its slug, because reads resolve by id", async () => {
		// The slug names the caller's own app; the id names another tenant's.
		mocks.getAppBySlugForOrg.mockResolvedValue({
			id: "app-mine",
			slug: "mine",
			organizationId: CALLER_ORG,
		});
		mocks.getAppById.mockResolvedValue({
			id: "app-x",
			slug: "victim",
			organizationId: OTHER_ORG,
		});
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, {
				aggregateApps: [
					{ slug: "mine", appId: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a" },
				],
			}),
		).rejects.toMatchObject(UNAVAILABLE_APP_ERROR);
	});

	it("rejects aggregateApps that reference an unknown slug", async () => {
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, {
				aggregateApps: [{ slug: "does-not-exist" }],
			}),
		).rejects.toMatchObject(UNAVAILABLE_APP_ERROR);
	});

	it.each(["", "."])(
		"rejects a same-zone upstream with hostname suffix %j for every principal",
		async (suffix) => {
			for (const ctx of [platformCtx(), tenantCtx()]) {
				await expect(
					assertTenantMcpConfigAllowed(db, ctx, CALLER_ORG, {
						mcpConfig: {
							upstreamMcpUrl: `https://x.mcp.tedix.dev${suffix}/mcp`,
						},
					}),
				).rejects.toMatchObject({ code: "BAD_REQUEST" });
			}
		},
	);

	it("allows only platform principals to set an external upstream with a lookalike host", async () => {
		const mcpConfig = {
			upstreamMcpUrl: "https://notmcp.tedix.dev.evil.example/mcp",
		};
		await expect(
			assertTenantMcpConfigAllowed(db, platformCtx(), CALLER_ORG, {
				mcpConfig,
			}),
		).resolves.toBeUndefined();
		await expect(
			assertTenantMcpConfigAllowed(db, tenantCtx(), CALLER_ORG, { mcpConfig }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
