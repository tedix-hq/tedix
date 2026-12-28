import { createRouterClient } from "@orpc/server";
import type { PreviewSourceAppRow } from "@tedix/db/queries/apps";
import type { ToolScopePreviewResult } from "@tedix/db/queries/tools/app-tools";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getAppById: vi.fn(),
	getAggregateAllowedSourceOrganizationIds: vi.fn(),
	listPreviewSourceAppsByIds: vi.fn(),
	listToolsForScopePreviewByAppIds: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	// `getAppMetadataJson` stays real: it is how this endpoint reads metadata.
	return {
		...actual,
		getAppById: mocks.getAppById,
	};
});

vi.mock("@tedix/db/queries/app-aggregate-sources", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAggregateAllowedSourceOrganizationIds:
			mocks.getAggregateAllowedSourceOrganizationIds,
	};
});

vi.mock("@tedix/db/queries/apps", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		listPreviewSourceAppsByIds: mocks.listPreviewSourceAppsByIds,
	};
});

vi.mock("@tedix/db/queries/tools/app-tools", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		listToolsForScopePreviewByAppIds: mocks.listToolsForScopePreviewByAppIds,
	};
});

import { previewToolScopesProcedure } from "./mcp-server-scopes";

const ORG_ID = "org-1";
const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

type ToolOverrides = Pick<ToolScopePreviewResult, "toolId"> &
	Partial<ToolScopePreviewResult>;

function makeToolRow(overrides: ToolOverrides): ToolScopePreviewResult {
	return {
		id: `tool-${overrides.toolId}`,
		title: overrides.toolId,
		appId: APP_ID,
		toolTypeId: "rpc",
		config: {},
		annotations: null,
		writeCapability: null,
		authRequired: false,
		visibility: "public",
		enabled: true,
		...overrides,
	};
}

function makeClient() {
	const context = {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/mcp-server"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions: ["apps:read"],
			roles: [],
		},
		waitUntil: () => {},
	} as unknown as BaseContext;

	return createRouterClient(
		{ previewToolScopes: previewToolScopesProcedure },
		{ context },
	);
}

function preview() {
	return makeClient().previewToolScopes({ appId: APP_ID });
}

function stubApp(
	mcpConfig: Record<string, unknown> | null,
	tools: ToolOverrides[],
) {
	mocks.getAppById.mockResolvedValue({
		id: APP_ID,
		slug: "acme",
		organizationId: ORG_ID,
		metadata: mcpConfig && { mcpConfig },
	});
	const rows = tools.map(makeToolRow);
	mocks.listToolsForScopePreviewByAppIds.mockImplementation(
		async (_db: unknown, appIds: string[]) =>
			rows.filter((row) => appIds.includes(row.appId)),
	);
}

function source(
	slug: string,
	overrides: Partial<PreviewSourceAppRow> = {},
): PreviewSourceAppRow {
	return {
		id: `${slug}-id`,
		slug,
		organizationId: ORG_ID,
		sourceOrgSlug: "acme",
		sourceOrgTenantId: "tenant-1",
		metadata: null,
		...overrides,
	};
}

function stubSources(...sources: PreviewSourceAppRow[]) {
	mocks.listPreviewSourceAppsByIds.mockImplementation(
		async (_db: unknown, ids: string[]) =>
			sources.filter((row) => ids.includes(row.id)),
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getAggregateAllowedSourceOrganizationIds.mockResolvedValue(new Set());
	mocks.listPreviewSourceAppsByIds.mockResolvedValue([]);
});

describe("previewToolScopes reports enforced scopes", () => {
	it("uses the endpoint namespace and configured Code Mode override", async () => {
		stubApp(
			{
				codeModeNamespaces: { books: "catalog" },
				toolScopes: { catalog: ["mcp:content.read"] },
			},
			[
				{ toolId: "get_app", config: { endpoint: "apps/get" } },
				{ toolId: "list_books", config: { endpoint: "books/list" } },
			],
		);

		expect((await preview()).toolScopes).toEqual({
			get_app: ["mcp:apps.read"],
			list_books: ["mcp:content.read"],
		});
	});

	it("groups unscoped tools separately from declared destructive tools without a scope map", async () => {
		stubApp(null, [
			{ toolId: "app_create", config: { endpoint: "app/test" } },
			{ toolId: "sync_ledger", writeCapability: "destructive" },
		]);

		const result = await preview();
		expect(result.toolScopes).toEqual({
			app_create: [],
			sync_ledger: ["mcp:content.admin"],
		});
		expect(result.grouped).toEqual({
			"(none)": ["app_create"],
			"mcp:content.admin": ["sync_ledger"],
		});
	});

	it("reports per-tool policy scopes for an enforcePolicies app", async () => {
		stubApp({ enforcePolicies: true }, [{ toolId: "list_invoices" }]);

		const result = await preview();
		expect(result.toolScopes).toEqual({
			list_invoices: ["mcp:list.invoices"],
		});
		expect(result.granularToolScopes).toEqual({
			list_invoices: ["mcp:list.invoices"],
		});
	});

	it("keeps explicit and destructive tool scopes on a wildcard-public app", async () => {
		stubApp({ toolScopes: { "*": [], list_invoices: ["mcp:content.write"] } }, [
			{ toolId: "list_invoices" },
			{ toolId: "list_books" },
			{ toolId: "sync_ledger", annotations: { destructiveHint: true } },
		]);

		expect((await preview()).toolScopes).toEqual({
			list_invoices: ["mcp:content.write"],
			list_books: [],
			sync_ledger: ["mcp:content.admin"],
		});
	});
});

describe("aggregate scope preview", () => {
	it("omits tools the MCP edge hides for missing capability mappings", async () => {
		stubApp(
			{
				toolScopes: {},
				aggregateApps: [{ slug: "cms", appId: "cms-id", prefix: "cms_site" }],
			},
			[
				{
					appId: "cms-id",
					toolId: "activate_media_usage",
					toolTypeId: "mcp",
					writeCapability: "destructive",
				},
				{
					appId: "cms-id",
					toolId: "content_get",
					toolTypeId: "mcp",
					writeCapability: "read",
				},
			],
		);
		stubSources(source("cms"));

		const result = await preview();
		expect(result.complete).toBe(true);
		expect(result.toolCount).toBe(1);
		expect(Object.keys(result.toolScopes)).toEqual(["cms_site__content_get"]);
		expect(result.unmappedTools).toEqual(["cms_site__activate_media_usage"]);
	});

	it("previews nested tools under the outer prefix and gateway scope policy", async () => {
		stubApp(
			{
				toolScopes: { bundle: ["mcp:apps.read"] },
				aggregateApps: [
					{ slug: "parent", appId: "parent-id", prefix: "bundle" },
				],
			},
			[{ appId: "child-id", toolId: "get_status" }],
		);
		stubSources(
			source("parent", {
				metadata: {
					mcpConfig: { aggregateApps: [{ slug: "child", appId: "child-id" }] },
				},
			}),
			source("child"),
		);

		expect((await preview()).toolScopes).toEqual({
			bundle__get_status: ["mcp:apps.read"],
		});
	});

	it("follows the linked app and skips foreign, missing, and cyclic sources", async () => {
		mocks.getAggregateAllowedSourceOrganizationIds.mockResolvedValue(
			new Set(["publisher-org"]),
		);
		stubApp(
			{
				toolScopes: { "*": ["mcp:apps.read"] },
				aggregateApps: [
					{ slug: "shared", appId: "shared-id", prefix: "mine" },
					{ slug: "cloud", appId: "cloud-id" },
					{ slug: "evil", appId: "evil-id" },
					{ slug: "missing", appId: "missing-id" },
				],
			},
			[
				{ appId: "publisher-shared", toolId: "publisher_items" },
				{ appId: "shared-id", toolId: "list_items" },
				{ appId: "cloud-id", toolId: "get_status" },
				{ appId: "evil-id", toolId: "private_items" },
			],
		);
		stubSources(
			source("shared", {
				id: "publisher-shared",
				organizationId: "publisher-org",
			}),
			source("shared", {
				metadata: {
					mcpConfig: { aggregateApps: [{ slug: "acme", appId: APP_ID }] },
				},
			}),
			source("cloud", { organizationId: "publisher-org" }),
			source("evil", { organizationId: "foreign-org" }),
		);

		const result = await preview();
		expect(result.toolScopes).toEqual({
			cloud__get_status: ["mcp:apps.read"],
			mine__list_items: ["mcp:apps.read"],
		});
		expect(result.skippedSources).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ slug: "acme", reason: "cycle detected" }),
				expect.objectContaining({
					slug: "evil",
					reason: "aggregate app is outside the allowed preview boundary",
				}),
				expect.objectContaining({
					slug: "missing",
					reason: "aggregate app not found",
				}),
			]),
		);
		expect(result.complete).toBe(false);
	});
});
