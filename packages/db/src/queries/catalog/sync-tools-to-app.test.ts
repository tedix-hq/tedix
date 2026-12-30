import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { DbClient } from "../../client";
import { appCatalog, apps } from "../../schema-pg/tables/access";
import { appCatalogMcpTools } from "../../schema-pg/tables/app-catalog";
import { appTools } from "../../schema-pg/tables/apps";
import { connectionProviders } from "../../schema-pg/tables/connections";
import { createMigratedPostgres } from "../../test/test-postgres";
import { batchNonEmpty } from "../../utils/batch";
import { getEnabledToolIdsForApps } from "../app-gating";
import { buildCatalogMcpConnectionAuth } from "./catalog-mcp-auth";
import { createBaseAppFromCatalog } from "./create-base-app";
import { syncCatalogToolsToApp } from "./sync-tools-to-app";

const enabledToolIds = async (
	db: Parameters<typeof getEnabledToolIdsForApps>[0],
) =>
	(await getEnabledToolIdsForApps(db, ["app-wc"])).map(({ toolId }) => toolId);

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('platform-org','Platform','platform-org')",
	);
	const batch = vi.spyOn(db, "batch");
	return {
		db,
		batchCalls: () => batch.mock.calls.length,
		resetBatchCalls: () => batch.mockClear(),
	};
}

type Db = DbClient;
type CatalogRow = typeof appCatalog.$inferInsert;
type AppRow = typeof apps.$inferInsert;
type SyncOptions = Parameters<typeof syncCatalogToolsToApp>[1];

const AT = "2026-08-18T00:00:00.000Z";
const MCP_URL = "https://mcp.acme.test/mcp";
const externalPolicy = {
	"com.tedix/policy": {
		riskTier: "external_side_effect",
		blastRadius: "external_system",
	},
};

function catalogEntry(id: string, extra: Partial<CatalogRow> = {}) {
	return {
		id,
		name: id,
		slug: id,
		toolSource: "upstream_mcp",
		connectorType: "MCP",
		lastSyncedAt: AT,
		...extra,
	} satisfies CatalogRow;
}

function baseApp(id: string, extra: Partial<AppRow> = {}) {
	return {
		id,
		organizationId: "platform-org",
		name: id,
		slug: id,
		...extra,
	} satisfies AppRow;
}

async function seed(
	db: Db,
	extra: { catalog?: Partial<CatalogRow>; app?: Partial<AppRow> } = {},
) {
	await db.insert(appCatalog).values(catalogEntry("catalog-wc", extra.catalog));
	await db
		.insert(apps)
		.values(baseApp("app-wc", { catalogAppId: "catalog-wc", ...extra.app }));
}

function catalogTool(
	id: string,
	toolName: string,
	annotations: Record<string, boolean> | null,
	catalogAppId = "catalog-wc",
) {
	const read = annotations?.readOnlyHint === true;
	return {
		id,
		catalogAppId,
		toolName,
		title: toolName,
		description: toolName,
		detectedAt: AT,
		lastSeenAt: AT,
		inputSchema: { type: "object" as const, properties: {} },
		...(annotations ? { annotations } : {}),
		meta: read
			? { "com.tedix/policy": { riskTier: "read", blastRadius: "none" } }
			: externalPolicy,
	};
}

function liveTool(toolName: string, mcpServerId: string, appId = "app-wc") {
	return {
		id: `tool-${toolName}`,
		appId,
		toolTypeId: "mcp",
		toolId: toolName,
		title: toolName,
		inputSchema: { type: "object" as const, properties: {} },
		config: {
			transport: "mcp" as const,
			mcpServerUrl: MCP_URL,
			mcpToolName: toolName,
			mcpServerId,
		},
		writeCapability: "read" as const,
		reviewState: "live" as const,
		enabled: true,
	};
}

const sync = (db: Db, extra: Partial<SyncOptions> = {}) =>
	syncCatalogToolsToApp(db, {
		catalogAppId: "catalog-wc",
		appId: "app-wc",
		mcpServerUrl: MCP_URL,
		dryRun: false,
		...extra,
	});

const appRows = (db: Db) => db.select().from(appTools);

describe("buildCatalogMcpConnectionAuth", () => {
	it("keeps base64 encoding and client-credentials exchange metadata", () => {
		expect(
			buildCatalogMcpConnectionAuth({
				connectionProviderId: "example",
				connectionScope: "hybrid",
				connectionScopes: ["read"],
				credentialProfile: { authEncoding: "base64" },
				clientCredentialsTokenUrl: "https://example.com/oauth/token",
			}),
		).toMatchObject({
			credentialPreference: "user-first",
			scopes: ["read"],
			encoding: "base64",
			clientCredentials: { tokenUrl: "https://example.com/oauth/token" },
		});
	});

	it("returns undefined when the app has no connection provider", () => {
		expect(
			buildCatalogMcpConnectionAuth({ connectionScope: "tenant" }),
		).toBeUndefined();
	});
});

describe("syncCatalogToolsToApp", () => {
	it("batches an 89-tool catalog into one base-app mutation round trip", async () => {
		const { db, batchCalls, resetBatchCalls } = await setup();
		await seed(db, {
			app: {
				visibility: "public",
				metadata: { mcpConfig: { upstreamMcpUrl: MCP_URL } },
			},
		});
		await db.insert(connectionProviders).values({
			id: "dataforseo-api-key",
			name: "DataForSEO API Key",
			description: "Official DataForSEO MCP access",
			icon: "key",
			category: "analytics",
			type: "api_key",
			descopeAppId: "dataforseo-api-key",
			recommendedScope: "tenant",
			supportedScopes: ["tenant"],
			requiredScopes: [],
			credentialProfile: {
				authHeader: "Authorization",
				authTemplate: "Basic {token}",
			},
		});
		// A sync refuses to create UNDECLARED rows, so the seeded catalog tools
		// declare write capability through annotations.
		await db.batch(
			batchNonEmpty(
				Array.from({ length: 89 }, (_, index) =>
					db.insert(appCatalogMcpTools).values(
						catalogTool(`ct-${index}`, `tool_${index}`, {
							readOnlyHint: false,
						}),
					),
				),
			),
		);
		resetBatchCalls();

		const syncInput = {
			connectionProviderId: "dataforseo-api-key",
			connectionScope: "tenant" as const,
		};
		const result = await sync(db, syncInput);
		expect(result.summary).toContain("89 created");
		expect(batchCalls()).toBe(1);

		const staleTools = await db
			.select({ id: appTools.id, config: appTools.config })
			.from(appTools)
			.limit(2);
		for (const tool of staleTools) {
			await db
				.update(appTools)
				.set({
					config: {
						...tool.config,
						auth: {
							type: "connection",
							connectionId: "dataforseo-api-key",
							scope: "tenant",
							credentialScope: "tenant",
						},
					},
				})
				.where(eq(appTools.id, tool.id));
		}
		resetBatchCalls();

		const repair = await sync(db, syncInput);
		expect(repair.summary).toContain("2 updated");
		expect(batchCalls()).toBe(1);
		const tools = await appRows(db);
		expect(tools).toHaveLength(89);
		for (const tool of tools) {
			expect(tool.config?.auth).toMatchObject({
				type: "connection",
				connectionId: "dataforseo-api-key",
				scope: "tenant",
				credentialScope: "tenant",
				header: "Authorization",
				template: "Basic {token}",
			});
			expect(tool.reviewState).toBe("pending");
			expect(tool.reviewDiff?.before).not.toBeUndefined();
		}

		const [app] = await db
			.select({ metadata: apps.metadata })
			.from(apps)
			.where(eq(apps.id, "app-wc"));
		expect(app?.metadata?.mcpConfig?.upstreamMcpUrl).toBeUndefined();
	});

	it("holds a changed live MCP definition pending with its before and after diff", async () => {
		const { db } = await setup();
		await seed(db);
		await db.insert(appCatalogMcpTools).values({
			...catalogTool("ct-review", "read_records", { readOnlyHint: true }),
			description: "New instructions",
		});
		await db.insert(appTools).values({
			...liveTool("read_records", "catalog-wc"),
			description: "Old instructions",
			schemaDialect: "json-schema-2020-12",
			schemaSource: "mcp",
			schemaSourceRef: "catalog-wc:read_records",
			schemaSourceHash: "old-hash",
		});

		await sync(db);
		const [tool] = await appRows(db);
		expect(tool?.reviewState).toBe("pending");
		expect(tool?.reviewDiff).toMatchObject({
			source: "upstream_mcp",
			before: { description: "Old instructions" },
			after: { description: "New instructions" },
		});
		// The approved definition stays live; the new one waits beside it.
		expect(tool?.description).toBe("Old instructions");
		expect(tool?.schemaSourceHash).toBe("old-hash");
		expect(tool?.reviewPending).toMatchObject({
			description: "New instructions",
			writeCapability: "read",
		});
		expect(await enabledToolIds(db)).toEqual(["read_records"]);

		// A repeat sync of the same upstream change raises no new review.
		const repeat = await sync(db);
		expect(repeat.summary).toContain("0 updated");
		expect((await appRows(db))[0]?.reviewBatchId).toBe(tool?.reviewBatchId);

		// A change that lets the tool do more hides it until an owner approves.
		await db.update(appCatalogMcpTools).set({
			annotations: { destructiveHint: true },
			meta: externalPolicy,
		});
		await sync(db);
		const [escalated] = await appRows(db);
		expect(escalated?.writeCapability).toBe("destructive");
		expect(escalated?.reviewPending ?? null).toBeNull();
		expect(await enabledToolIds(db)).toEqual([]);
	});

	it("takes over rows of a deleted catalog entry but not of a live one", async () => {
		const { db } = await setup();
		await db.insert(appCatalog).values(catalogEntry("catalog-live"));
		await seed(db, { app: { catalogAppId: null } });
		for (const [toolName, owner] of [
			["list_sites", "catalog-deleted"],
			["get_site", "catalog-live"],
		] as const) {
			await db
				.insert(appCatalogMcpTools)
				.values(
					catalogTool(`ct-${toolName}`, toolName, { readOnlyHint: true }),
				);
			await db.insert(appTools).values(liveTool(toolName, owner));
		}

		const result = await sync(db);
		expect(result.errors).toEqual([
			expect.stringContaining('Tool id conflict: "get_site"'),
		]);
		// Without a first-party release the takeover waits for owner review.
		const pendingOwners = Object.fromEntries(
			(await appRows(db)).map((row) => [
				row.toolId,
				row.reviewPending?.config?.mcpServerId,
			]),
		);
		expect(pendingOwners).toEqual({
			list_sites: "catalog-wc",
			get_site: undefined,
		});
	});

	it("adopts a named base app only when no live entry still uses it", async () => {
		const { db } = await setup();
		for (const [id, isDiscoverable] of [
			["catalog-official", true],
			["catalog-hidden", false],
			["catalog-live", true],
		] as const) {
			await db.insert(appCatalog).values(
				catalogEntry(id, {
					mcpEndpointNormalized: "https://mcp.vendor.example/mcp",
					status: "ENABLED",
					isDiscoverable,
				}),
			);
		}
		for (const [id, catalogAppId] of [
			["app-hidden", "catalog-hidden"],
			["app-live", "catalog-live"],
		] as const) {
			await db.insert(apps).values(baseApp(id, { catalogAppId }));
		}
		await db.insert(apps).values(
			baseApp("install-hidden", {
				catalogAppId: "catalog-hidden",
				sourceAppId: "app-hidden",
			}),
		);
		const adopt = (
			adoptBaseAppId: string,
			organizationId = "platform-org",
			dryRun = false,
		) =>
			createBaseAppFromCatalog(db, {
				catalogAppId: "catalog-official",
				organizationId,
				adoptBaseAppId,
				dryRun,
			});

		await expect(adopt("app-live")).rejects.toThrow(/still serves/);
		await expect(adopt("app-hidden", "tenant-org")).rejects.toThrow(
			/not a base app/,
		);
		expect(await adopt("app-hidden", "platform-org", true)).toMatchObject({
			movedInstalls: 1,
		});
		expect(await adopt("app-hidden")).toMatchObject({
			movedInstalls: 1,
			app: { id: "app-hidden" },
			created: false,
			adoptedOrphan: true,
			previousCatalogAppId: "catalog-hidden",
		});
		const links = await db
			.select({ id: apps.id, catalogAppId: apps.catalogAppId })
			.from(apps);
		expect(
			Object.fromEntries(links.map((row) => [row.id, row.catalogAppId])),
		).toEqual({
			"app-hidden": "catalog-official",
			"app-live": "catalog-live",
			"install-hidden": "catalog-official",
		});
	});

	it.each(["https://builder.tedix.dev/mcp", "https://third-party.example/mcp"])(
		"releases only first-party tools, including pending leftovers: %s",
		async (endpoint) => {
			const { db } = await setup();
			await seed(db, { catalog: { mcpEndpointNormalized: endpoint } });
			await db
				.insert(appCatalogMcpTools)
				.values(catalogTool("ct-1", "read_records", { readOnlyHint: true }));
			const options = { mcpServerUrl: endpoint };
			await sync(db, options);
			expect(await enabledToolIds(db)).toEqual([]);
			const firstPartyRelease = {
				mcpServerUrl: endpoint,
				deployedSha: "a".repeat(40),
			};
			await sync(db, { ...options, firstPartyRelease });
			const live = endpoint === "https://builder.tedix.dev/mcp";
			let [row] = await appRows(db);
			expect(row?.reviewState).toBe(live ? "live" : "pending");
			expect(await enabledToolIds(db)).toEqual(live ? ["read_records"] : []);
			if (live)
				expect(row?.reviewDiff?.approval).toMatchObject({
					approvedBy: "system:first-party-release",
					deployedSha: firstPartyRelease.deployedSha,
				});
			await db.update(appCatalogMcpTools).set({ description: "Changed" });
			await db
				.insert(appCatalogMcpTools)
				.values(catalogTool("ct-2", "read_new", { readOnlyHint: true }));
			await sync(db, { ...options, firstPartyRelease });
			const rows = await appRows(db);
			expect(
				rows.every((tool) => tool.reviewState === (live ? "live" : "pending")),
			).toBe(true);
			if (live) {
				[row] = rows.filter((tool) => tool.toolId === "read_records");
				expect(row?.description).toBe("Changed");
				expect(row?.reviewPending).toBeNull();
			}
		},
	);
});

describe("syncCatalogToolsToApp write capability", () => {
	it.each([false, true])(
		"isolates invalid policies while staging valid schema changes (dryRun=%s)",
		async (dryRun) => {
			const { db } = await setup();
			await seed(db);
			await db.insert(appCatalogMcpTools).values([
				catalogTool("valid", "list_versions", { readOnlyHint: true }),
				catalogTool("invalid-existing", "publish_page", {
					readOnlyHint: false,
				}),
			]);
			await sync(db);
			await db.update(appTools).set({ reviewState: "live" });
			const before = await appRows(db);
			const invalidMeta = {
				"com.tedix/policy": {
					riskTier: "high_impact_write",
					blastRadius: "single_resource",
				},
			};
			await db
				.update(appCatalogMcpTools)
				.set({ meta: invalidMeta })
				.where(eq(appCatalogMcpTools.id, "invalid-existing"));
			await db.insert(appCatalogMcpTools).values({
				...catalogTool("invalid-new", "publish_site", { readOnlyHint: false }),
				meta: invalidMeta,
			});
			const outputSchema = {
				type: "object" as const,
				properties: { versions: { type: "array" as const } },
			};
			await db
				.update(appCatalogMcpTools)
				.set({ outputSchema })
				.where(eq(appCatalogMcpTools.id, "valid"));

			const result = await sync(db, { dryRun });
			expect(result.errors).toHaveLength(2);
			expect(
				result.errors.every((error) =>
					error.includes("single_resource is not valid for high_impact_write"),
				),
			).toBe(true);
			const skipped = (toolName: string) =>
				expect.objectContaining({
					toolName,
					action: "skipped",
					reason: expect.stringContaining("invalid policy"),
				});
			expect(result.results).toEqual(
				expect.arrayContaining([
					skipped("publish_page"),
					skipped("publish_site"),
					expect.objectContaining({
						toolName: "list_versions",
						action: dryRun ? "would_update" : "updated",
					}),
				]),
			);
			const after = await appRows(db);
			expect(after).toHaveLength(2);
			const find = (rows: typeof after, toolId: string) =>
				rows.find((tool) => tool.toolId === toolId);
			expect(find(after, "publish_page")).toMatchObject({
				...find(before, "publish_page"),
				enabled: dryRun,
				updatedAt: expect.any(String),
			});
			if (dryRun) {
				expect(after).toEqual(before);
			} else {
				expect(find(after, "list_versions")).toMatchObject({
					reviewState: "pending",
					reviewPending: { outputSchema },
					outputSchema: find(before, "list_versions")?.outputSchema,
				});
			}
		},
	);

	it("retains sampled shapes across refreshes until upstream declares an output schema", async () => {
		const { db } = await setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-1", "list_records", { readOnlyHint: true }));
		await sync(db);
		const inferred = {
			type: "string" as const,
			"x-tedix-provenance": "inferred",
		};
		await db.update(appTools).set({ outputSchema: inferred });
		await sync(db);
		expect((await appRows(db))[0]?.outputSchema).toEqual(inferred);
		await db
			.update(appCatalogMcpTools)
			.set({ outputSchema: { type: "number" } });
		await sync(db);
		expect((await appRows(db))[0]?.outputSchema).toEqual({ type: "number" });
	});

	it("populates write_capability from upstream annotations", async () => {
		const { db } = await setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values([
				catalogTool("ct-1", "delete_thing", { destructiveHint: true }),
				catalogTool("ct-2", "get_thing", { readOnlyHint: true }),
				catalogTool("ct-3", "edit_thing", { readOnlyHint: false }),
			]);
		await sync(db);
		const rows = await appRows(db);
		expect(
			Object.fromEntries(rows.map((r) => [r.toolId, r.writeCapability])),
		).toEqual({
			delete_thing: "destructive",
			get_thing: "read",
			edit_thing: "write",
		});
	});

	// The production shape: upstream sends nothing at all. A new row can no
	// longer be born UNDECLARED — a sync names every tool that needs an
	// explicit scope decision instead of silently gating it forever.
	it("refuses to create an undeclared tool row, reporting it on a dry run", async () => {
		const { db } = await setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));

		const preview = await sync(db, { dryRun: true });
		expect(preview.results).toEqual([
			{
				toolName: "createJiraIssue",
				action: "skipped",
				reason: expect.stringContaining("no declared write capability"),
			},
		]);
		const result = await sync(db);
		expect(result.errors).toEqual([
			expect.stringMatching(/createJiraIssue.*writeCapabilityOverrides/s),
		]);
		expect(await appRows(db)).toHaveLength(0);
	});

	it("keeps a stored tool on its own risk tier when upstream sends none", async () => {
		const { db } = await setup();
		await seed(db);
		await db.insert(appCatalogMcpTools).values({
			...catalogTool("ct-1", "update_values", { readOnlyHint: false }),
			meta: null,
		});
		await db.insert(appTools).values({
			...liveTool("update_values", "catalog-wc"),
			writeCapability: "write",
			meta: externalPolicy,
		});
		const result = await sync(db);
		expect(result.errors).toEqual([]);
		expect((await appRows(db))[0]).toMatchObject({ enabled: true });
		const [row] = await appRows(db);
		expect(row?.reviewPending?.meta ?? row?.meta).toEqual(externalPolicy);
	});

	it("imports valid tools while rejecting destructive tools missing risk metadata", async () => {
		const { db } = await setup();
		await seed(db);
		await db.insert(appCatalogMcpTools).values([
			catalogTool("valid-read", "list_notes", { readOnlyHint: true }),
			{
				...catalogTool("missing-tier", "delete_notes", {
					destructiveHint: true,
				}),
				meta: null,
			},
		]);
		const preview = await sync(db, { dryRun: true });
		expect(await appRows(db)).toEqual([]);
		const result = await sync(db);
		expect(result.errors).toEqual(preview.errors);
		expect(result.results).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ toolName: "list_notes", action: "created" }),
				{
					toolName: "delete_notes",
					action: "skipped",
					reason: expect.stringContaining(
						'set riskTier and blastRadius under _meta["com.tedix/policy"]',
					),
				},
			]),
		);
		expect((await appRows(db)).map((tool) => tool.toolId)).toEqual([
			"list_notes",
		]);
		await db.update(appTools).set({ reviewState: "live" });
		expect(await enabledToolIds(db)).toEqual(["list_notes"]);
	});

	it("reads undeclared upstream tools from mcpConfig.writeCapabilityOverrides", async () => {
		const { db } = await setup();
		await seed(db, {
			app: {
				metadata: {
					mcpConfig: {
						writeCapabilityOverrides: {
							createJiraIssue: "write",
							bogus_entry: "explode",
						},
					},
				},
			},
		});
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));
		await sync(db);
		expect((await appRows(db))[0]?.writeCapability).toBe("write");
	});

	// The remediation path for third-party tools whose upstream sends no
	// annotations at all: an operator declares the capability by hand. A routine
	// sync used to erase it, and at the apps/mcp destructive gate the swing was
	// GATED -> UNGATED, not fail-safe.
	it("creates undeclared tools through overrides and preserves a later operator declaration", async () => {
		const { db } = await setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));
		await sync(db, { writeCapabilityOverrides: { createJiraIssue: "write" } });
		expect((await appRows(db))[0]?.writeCapability).toBe("write");

		// Operator classifies it by hand — `annotations` deliberately untouched,
		// which is exactly what `updateAppTool` writes.
		await db.update(appTools).set({ writeCapability: "destructive" });
		await sync(db);

		const [row] = await appRows(db);
		expect(row?.writeCapability).toBe("destructive");
		// A null derivation carries no information, so it must not contradict.
		expect(row?.annotations ?? null).toBeNull();
	});

	it("re-syncs a row whose annotations were already right but whose column is NULL", async () => {
		// Rows written before the column existed. Without a dedicated change
		// check the sync would report "Already in sync" and they would stay
		// unclassified forever.
		const { db } = await setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-1", "get_thing", { readOnlyHint: true }));
		await sync(db);
		await db.update(appTools).set({ writeCapability: null });

		const result = await sync(db);
		expect(result.summary).toContain("1 updated");
		expect((await appRows(db))[0]?.writeCapability).toBe("read");
	});

	it.each([
		"unchanged",
		"input-schema",
		"output-schema",
		"upstream-url",
		"source-hash",
		"credentials",
	])(
		"keeps read review only for unchanged execution contracts: %s",
		async (change) => {
			const { db } = await setup();
			await seed(db);
			await db
				.insert(appCatalogMcpTools)
				.values(catalogTool("ct-1", "get_thing", { readOnlyHint: true }));
			await sync(db);
			const [original] = await appRows(db);
			await db.update(appTools).set({
				config: { ...original!.config, connectionReadOnly: true },
				...(change === "source-hash"
					? { schemaSourceHash: "obsolete-reviewed-source" }
					: {}),
			});
			if (change === "input-schema")
				await db.update(appCatalogMcpTools).set({
					inputSchema: {
						type: "object",
						properties: { action: { type: "string" } },
					},
				});
			if (change === "output-schema")
				await db.update(appCatalogMcpTools).set({
					outputSchema: {
						type: "object",
						properties: { result: { type: "string" } },
					},
				});
			const updatedInput = {
				...(change === "upstream-url"
					? { mcpServerUrl: "https://changed.acme.test/mcp" }
					: {}),
				...(change === "credentials"
					? { connectionProviderId: "acme", connectionScope: "tenant" as const }
					: {}),
			};
			await sync(db, { ...updatedInput, dryRun: true });
			expect((await appRows(db))[0]!.config?.connectionReadOnly).toBe(true);
			await sync(db, updatedInput);
			const [row] = await appRows(db);
			expect(row!.writeCapability).toBe("read");
			expect(row!.annotations?.readOnlyHint).toBe(true);
			expect(row!.config?.connectionReadOnly).toBe(change === "unchanged");
		},
	);
});
