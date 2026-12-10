import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { appCatalog, appCatalogMcpTools } from "../../schema/catalog";
import { connectionProviders } from "../../schema/connection-providers";
import { apps, appTools, skillEntries } from "../../schema/index";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { batchNonEmpty } from "../../utils/batch";
import { getEnabledToolIdsForApp } from "../app-gating";
import { createBaseAppFromCatalog } from "./create-base-app";
import {
	buildCatalogMcpConnectionAuth,
	syncCatalogToolsToApp,
} from "./sync-tools-to-app";

function setup() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			appCatalog,
			appCatalogMcpTools,
			apps,
			appTools,
			connectionProviders,
			skillEntries,
		),
	);
	const facade = createD1Facade(sqlite);
	let batchCalls = 0;
	const originalBatch = facade.batch.bind(facade);
	facade.batch = ((statements) => {
		batchCalls++;
		return originalBatch(statements);
	}) as D1Database["batch"];
	return {
		db: createDbClient(facade),
		batchCalls: () => batchCalls,
		resetBatchCalls: () => {
			batchCalls = 0;
		},
	};
}

describe("buildCatalogMcpConnectionAuth", () => {
	it("preserves provider-specific Basic authentication on catalog MCP tools", () => {
		expect(
			buildCatalogMcpConnectionAuth({
				connectionProviderId: "dataforseo-api-key",
				connectionScope: "tenant",
				credentialProfile: {
					authHeader: "Authorization",
					authTemplate: "Basic {token}",
				},
			}),
		).toEqual({
			type: "connection",
			connectionId: "dataforseo-api-key",
			scope: "tenant",
			credentialScope: "tenant",
			header: "Authorization",
			template: "Basic {token}",
		});
	});

	it("keeps base64 encoding and client-credentials exchange metadata", () => {
		expect(
			buildCatalogMcpConnectionAuth({
				connectionProviderId: "example",
				connectionScope: "hybrid",
				connectionScopes: ["read"],
				credentialProfile: {
					authEncoding: "base64",
				},
				clientCredentialsTokenUrl: "https://example.com/oauth/token",
			}),
		).toMatchObject({
			credentialPreference: "user-first",
			scopes: ["read"],
			encoding: "base64",
			clientCredentials: {
				tokenUrl: "https://example.com/oauth/token",
			},
		});
	});

	it("returns undefined when the app has no connection provider", () => {
		expect(
			buildCatalogMcpConnectionAuth({
				connectionScope: "tenant",
			}),
		).toBeUndefined();
	});

	it("batches an 89-tool catalog into one base-app mutation round trip", async () => {
		const { db, batchCalls, resetBatchCalls } = setup();
		const catalogAppId = "catalog-dataforseo";
		const appId = "app-dataforseo";

		await db.insert(appCatalog).values({
			id: catalogAppId,
			name: "DataForSEO",
			slug: "dataforseo",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			authTypes: ["API_KEY"],
			lastSyncedAt: "2026-08-02T00:00:00.000Z",
		});
		await db.insert(apps).values({
			id: appId,
			organizationId: "platform-org",
			name: "DataForSEO",
			slug: "dataforseo",
			visibility: "public",
			catalogAppId,
			metadata: {
				mcpConfig: {
					upstreamMcpUrl: "https://mcp.dataforseo.com/mcp",
				},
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

		await db.batch(
			batchNonEmpty(
				Array.from({ length: 89 }, (_, index) =>
					db.insert(appCatalogMcpTools).values({
						id: `catalog-tool-${index}`,
						catalogAppId,
						toolName: `dataforseo_tool_${index}`,
						title: `DataForSEO Tool ${index}`,
						description: `Official DataForSEO tool ${index}`,
						detectedAt: "2026-08-02T00:00:00.000Z",
						lastSeenAt: "2026-08-02T00:00:00.000Z",
						inputSchema: {
							type: "object",
							properties: { keyword: { type: "string" } },
						},
						// A sync refuses to create UNDECLARED rows, so the seeded
						// catalog tools declare write capability through annotations.
						annotations: { readOnlyHint: false },
						meta: {
							"com.tedix/policy": {
								riskTier: "external_side_effect",
								blastRadius: "external_system",
							},
						},
					}),
				),
			),
		);
		resetBatchCalls();

		const syncInput = {
			catalogAppId,
			appId,
			mcpServerUrl: "https://mcp.dataforseo.com/mcp",
			connectionProviderId: "dataforseo-api-key",
			connectionScope: "tenant" as const,
			dryRun: false,
		};
		const result = await syncCatalogToolsToApp(db, syncInput);

		expect(result.summary).toContain("89 created");
		expect(batchCalls()).toBe(1);

		const staleTools = await db
			.select({ id: appTools.id, config: appTools.config })
			.from(appTools)
			.where(eq(appTools.appId, appId))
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

		const repair = await syncCatalogToolsToApp(db, syncInput);
		expect(repair.summary).toContain("2 updated");
		expect(batchCalls()).toBe(1);
		const tools = await db
			.select({ config: appTools.config })
			.from(appTools)
			.where(eq(appTools.appId, appId));
		expect(tools).toHaveLength(89);
		for (const tool of tools) {
			expect(tool.config?.auth).toMatchObject({
				type: "connection",
				connectionId: "dataforseo-api-key",
				scope: "tenant",
				header: "Authorization",
				template: "Basic {token}",
			});
		}
		const reviewStates = await db
			.select({ state: appTools.reviewState, diff: appTools.reviewDiff })
			.from(appTools)
			.where(eq(appTools.appId, appId));
		expect(reviewStates.every((tool) => tool.state === "pending")).toBe(true);
		expect(reviewStates.every((tool) => tool.diff?.before !== undefined)).toBe(
			true,
		);

		const [app] = await db
			.select({ metadata: apps.metadata })
			.from(apps)
			.where(eq(apps.id, appId));
		expect(app?.metadata?.mcpConfig?.upstreamMcpUrl).toBeUndefined();
	});

	it("holds a changed live MCP definition pending with its before and after diff", async () => {
		const { db } = setup();
		await db.insert(appCatalog).values({
			id: "catalog-review",
			name: "Review",
			slug: "review",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			lastSyncedAt: "2026-11-06T00:00:00.000Z",
		});
		await db.insert(apps).values({
			id: "app-review",
			organizationId: "platform-org",
			name: "Review",
			slug: "review",
			catalogAppId: "catalog-review",
		});
		await db.insert(appCatalogMcpTools).values({
			id: "catalog-tool-review",
			catalogAppId: "catalog-review",
			toolName: "read_records",
			description: "New instructions",
			inputSchema: { type: "object", properties: {} },
			annotations: { readOnlyHint: true },
			detectedAt: "2026-11-06T00:00:00.000Z",
			lastSeenAt: "2026-11-06T00:00:00.000Z",
		});
		await db.insert(appTools).values({
			id: "tool-review",
			appId: "app-review",
			toolTypeId: "mcp",
			toolId: "read_records",
			title: "Read Records",
			description: "Old instructions",
			inputSchema: { type: "object", properties: {} },
			config: {
				transport: "mcp",
				mcpServerUrl: "https://review.example/mcp",
				mcpToolName: "read_records",
				mcpServerId: "catalog-review",
			},
			writeCapability: "read",
			schemaDialect: "json-schema-2020-12",
			schemaSource: "mcp",
			schemaSourceRef: "catalog-review:read_records",
			schemaSourceHash: "old-hash",
			reviewState: "live",
			enabled: true,
		});

		await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-review",
			appId: "app-review",
			mcpServerUrl: "https://review.example/mcp",
			dryRun: false,
		});
		const [tool] = await db
			.select()
			.from(appTools)
			.where(eq(appTools.id, "tool-review"));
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
		expect(await getEnabledToolIdsForApp(db, "app-review")).toEqual([
			"read_records",
		]);

		// A repeat sync of the same upstream change raises no new review.
		const repeat = await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-review",
			appId: "app-review",
			mcpServerUrl: "https://review.example/mcp",
			dryRun: false,
		});
		expect(repeat.summary).toContain("0 updated");
		const [after] = await db
			.select({ batch: appTools.reviewBatchId })
			.from(appTools)
			.where(eq(appTools.id, "tool-review"));
		expect(after?.batch).toBe(tool?.reviewBatchId);

		// A change that lets the tool do more hides it until an owner approves.
		await db
			.update(appCatalogMcpTools)
			.set({
				annotations: { destructiveHint: true },
				meta: {
					"com.tedix/policy": {
						riskTier: "external_side_effect",
						blastRadius: "external_system",
					},
				},
			})
			.where(eq(appCatalogMcpTools.id, "catalog-tool-review"));
		await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-review",
			appId: "app-review",
			mcpServerUrl: "https://review.example/mcp",
			dryRun: false,
		});
		const [escalated] = await db
			.select()
			.from(appTools)
			.where(eq(appTools.id, "tool-review"));
		expect(escalated?.writeCapability).toBe("destructive");
		expect(escalated?.reviewPending ?? null).toBeNull();
		expect(await getEnabledToolIdsForApp(db, "app-review")).toEqual([]);
	});

	it("takes over rows of a deleted catalog entry but not of a live one", async () => {
		const { db } = setup();
		const url = "https://cms.example/mcp";
		for (const id of ["catalog-new", "catalog-live"]) {
			await db.insert(appCatalog).values({
				id,
				name: id,
				slug: id,
				toolSource: "upstream_mcp",
				connectorType: "MCP",
				lastSyncedAt: "2026-12-03T00:00:00.000Z",
			});
		}
		await db.insert(apps).values({
			id: "app-cms",
			organizationId: "platform-org",
			name: "CMS",
			slug: "cms",
		});
		for (const [toolName, owner] of [
			["list_sites", "catalog-deleted"],
			["get_site", "catalog-live"],
		] as const) {
			await db.insert(appCatalogMcpTools).values({
				id: `catalog-tool-${toolName}`,
				catalogAppId: "catalog-new",
				toolName,
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true },
				detectedAt: "2026-12-03T00:00:00.000Z",
				lastSeenAt: "2026-12-03T00:00:00.000Z",
			});
			await db.insert(appTools).values({
				id: `tool-${toolName}`,
				appId: "app-cms",
				toolTypeId: "mcp",
				toolId: toolName,
				title: toolName,
				inputSchema: { type: "object", properties: {} },
				config: {
					transport: "mcp",
					mcpServerUrl: url,
					mcpToolName: toolName,
					mcpServerId: owner,
				},
				writeCapability: "read",
				reviewState: "live",
				enabled: true,
			});
		}

		const sync = await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-new",
			appId: "app-cms",
			mcpServerUrl: url,
			dryRun: false,
		});
		expect(sync.errors).toEqual([
			expect.stringContaining('Tool id conflict: "get_site"'),
		]);
		// Without a first-party release the takeover waits for owner review.
		const rows = await db
			.select({ toolId: appTools.toolId, pending: appTools.reviewPending })
			.from(appTools)
			.where(eq(appTools.appId, "app-cms"));
		const pendingOwners = Object.fromEntries(
			rows.map((row) => [row.toolId, row.pending?.config?.mcpServerId]),
		);
		expect(pendingOwners).toEqual({
			list_sites: "catalog-new",
			get_site: undefined,
		});
	});

	it("adopts a named base app only when no live entry still uses it", async () => {
		const { db } = setup();
		for (const [id, isDiscoverable] of [
			["catalog-official", true],
			["catalog-hidden", false],
			["catalog-live", true],
		] as const) {
			await db.insert(appCatalog).values({
				id,
				name: id,
				slug: id,
				toolSource: "upstream_mcp",
				connectorType: "MCP",
				mcpEndpointNormalized: "https://mcp.vendor.example/mcp",
				status: "ENABLED",
				isDiscoverable,
				lastSyncedAt: "2026-12-10T00:00:00.000Z",
			});
		}
		for (const [id, catalogAppId] of [
			["app-hidden", "catalog-hidden"],
			["app-live", "catalog-live"],
		] as const) {
			await db.insert(apps).values({
				id,
				organizationId: "platform-org",
				name: id,
				slug: id,
				catalogAppId,
			});
		}
		const adopt = (adoptBaseAppId: string, organizationId = "platform-org") =>
			createBaseAppFromCatalog(db, {
				catalogAppId: "catalog-official",
				organizationId,
				adoptBaseAppId,
				dryRun: false,
			});

		await expect(adopt("app-live")).rejects.toThrow(/still serves/);
		await expect(adopt("app-hidden", "tenant-org")).rejects.toThrow(
			/not a base app/,
		);
		const result = await adopt("app-hidden");
		expect(result).toMatchObject({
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
		});
	});
});

describe("syncCatalogToolsToApp write capability", () => {
	async function seed(db: ReturnType<typeof setup>["db"]) {
		await db.insert(appCatalog).values({
			id: "catalog-wc",
			name: "Acme",
			slug: "acme",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			authTypes: ["API_KEY"],
			lastSyncedAt: "2026-08-18T00:00:00.000Z",
		});
		await db.insert(apps).values({
			id: "app-wc",
			organizationId: "platform-org",
			name: "Acme",
			slug: "acme",
			visibility: "public",
			catalogAppId: "catalog-wc",
		});
	}

	const catalogTool = (
		id: string,
		toolName: string,
		annotations: Record<string, boolean> | null,
	) => ({
		id,
		catalogAppId: "catalog-wc",
		toolName,
		title: toolName,
		description: toolName,
		detectedAt: "2026-08-18T00:00:00.000Z",
		lastSeenAt: "2026-08-18T00:00:00.000Z",
		inputSchema: { type: "object" as const, properties: {} },
		...(annotations ? { annotations } : {}),
		meta: {
			"com.tedix/policy": {
				riskTier:
					annotations?.readOnlyHint === true ? "read" : "external_side_effect",
				blastRadius:
					annotations?.readOnlyHint === true ? "none" : "external_system",
			},
		},
	});

	it.each([false, true])(
		"isolates invalid policies while staging valid schema changes (dryRun=%s)",
		async (dryRun) => {
			const { db } = setup();
			await seed(db);
			await db.insert(appCatalogMcpTools).values([
				catalogTool("valid", "list_versions", { readOnlyHint: true }),
				catalogTool("invalid-existing", "publish_page", {
					readOnlyHint: false,
				}),
			]);
			const options = {
				catalogAppId: "catalog-wc",
				appId: "app-wc",
				mcpServerUrl: "https://mcp.acme.test/mcp",
				dryRun: false,
			};
			await syncCatalogToolsToApp(db, options);
			await db.update(appTools).set({ reviewState: "live" });
			const before = await db.select().from(appTools);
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

			const result = await syncCatalogToolsToApp(db, { ...options, dryRun });
			expect(result.errors).toHaveLength(2);
			expect(
				result.errors.every((error) =>
					error.includes("single_resource is not valid for high_impact_write"),
				),
			).toBe(true);
			expect(result.results).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						toolName: "publish_page",
						action: "skipped",
						reason: expect.stringContaining("invalid policy"),
					}),
					expect.objectContaining({
						toolName: "publish_site",
						action: "skipped",
						reason: expect.stringContaining("invalid policy"),
					}),
					expect.objectContaining({
						toolName: "list_versions",
						action: dryRun ? "would_update" : "updated",
					}),
				]),
			);
			const after = await db.select().from(appTools);
			expect(after).toHaveLength(2);
			expect(
				after.find((tool) => tool.toolId === "publish_page"),
			).toMatchObject({
				...before.find((tool) => tool.toolId === "publish_page"),
				enabled: dryRun,
				updatedAt: expect.any(String),
			});
			if (dryRun) {
				expect(after).toEqual(before);
			} else {
				expect(
					after.find((tool) => tool.toolId === "list_versions"),
				).toMatchObject({
					reviewState: "pending",
					reviewPending: { outputSchema },
					outputSchema: before.find((tool) => tool.toolId === "list_versions")
						?.outputSchema,
				});
			}
		},
	);

	it("retains sampled shapes across refreshes until upstream declares an output schema", async () => {
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(
				catalogTool("catalog-row", "list_records", { readOnlyHint: true }),
			);
		const options = {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		};
		await syncCatalogToolsToApp(db, options);
		const inferred = {
			type: "string" as const,
			"x-tedix-provenance": "inferred",
		};
		await db.update(appTools).set({ outputSchema: inferred });
		await syncCatalogToolsToApp(db, options);
		expect((await db.select().from(appTools))[0]?.outputSchema).toEqual(
			inferred,
		);
		await db
			.update(appCatalogMcpTools)
			.set({ outputSchema: { type: "number" } });
		await syncCatalogToolsToApp(db, options);
		expect((await db.select().from(appTools))[0]?.outputSchema).toEqual({
			type: "number",
		});
	});

	it("populates write_capability from upstream annotations", async () => {
		const { db } = setup();
		await seed(db);
		await db.batch(
			batchNonEmpty([
				db.insert(appCatalogMcpTools).values(
					catalogTool("ct-1", "acme_delete_thing", {
						destructiveHint: true,
					}),
				),
				db
					.insert(appCatalogMcpTools)
					.values(
						catalogTool("ct-2", "acme_get_thing", { readOnlyHint: true }),
					),
				db.insert(appCatalogMcpTools).values(
					catalogTool("ct-3", "acme_edit_thing", {
						readOnlyHint: false,
					}),
				),
			]),
		);

		await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		});

		const rows = await db
			.select({
				toolId: appTools.toolId,
				writeCapability: appTools.writeCapability,
			})
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		const byTool = new Map(rows.map((r) => [r.toolId, r.writeCapability]));
		expect(byTool.get("acme_delete_thing")).toBe("destructive");
		expect(byTool.get("acme_get_thing")).toBe("read");
		expect(byTool.get("acme_edit_thing")).toBe("write");
	});

	// The production shape: upstream sends nothing at all. A new row can no
	// longer be born UNDECLARED — an applied sync names every tool that needs
	// an explicit scope decision instead of silently gating it forever.
	it("refuses to create an undeclared tool row on an applied sync", async () => {
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));

		const result = await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		});
		expect(result.errors).toEqual([
			expect.stringMatching(/createJiraIssue.*writeCapabilityOverrides/s),
		]);

		const rows = await db
			.select({ toolId: appTools.toolId })
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		expect(rows).toHaveLength(0);
	});

	it("reports undeclared new tools as skipped on a dry run", async () => {
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));

		const result = await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: true,
		});

		expect(result.results).toEqual([
			{
				toolName: "createJiraIssue",
				action: "skipped",
				reason: expect.stringContaining("no declared write capability"),
			},
		]);
	});

	it("imports valid tools while rejecting destructive tools missing risk metadata", async () => {
		const { db } = setup();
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
		const options = {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		};
		const preview = await syncCatalogToolsToApp(db, {
			...options,
			dryRun: true,
		});
		expect(await db.select().from(appTools)).toEqual([]);
		const result = await syncCatalogToolsToApp(db, options);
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
		expect(
			(await db.select().from(appTools)).map((tool) => tool.toolId),
		).toEqual(["list_notes"]);
		await db.update(appTools).set({ reviewState: "live" });
		expect(await getEnabledToolIdsForApp(db, "app-wc")).toEqual(["list_notes"]);
	});

	it("creates undeclared upstream tools through the override map", async () => {
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));

		await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
			writeCapabilityOverrides: { createJiraIssue: "write" },
		});

		const [row] = await db
			.select({ writeCapability: appTools.writeCapability })
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		expect(row?.writeCapability).toBe("write");
	});

	it("reads undeclared upstream tools from mcpConfig.writeCapabilityOverrides", async () => {
		const { db } = setup();
		await db.insert(appCatalog).values({
			id: "catalog-wc",
			name: "Acme",
			slug: "acme",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			authTypes: ["API_KEY"],
			lastSyncedAt: "2026-08-18T00:00:00.000Z",
		});
		await db.insert(apps).values({
			id: "app-wc",
			organizationId: "platform-org",
			name: "Acme",
			slug: "acme",
			visibility: "public",
			catalogAppId: "catalog-wc",
			metadata: {
				mcpConfig: {
					writeCapabilityOverrides: {
						createJiraIssue: "write",
						bogus_entry: "explode",
					},
				},
			},
		});
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));

		await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		});

		const [row] = await db
			.select({ writeCapability: appTools.writeCapability })
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		expect(row?.writeCapability).toBe("write");
	});

	// The remediation path for the ~52 third-party tools whose upstream sends no
	// annotations at all: an operator declares the capability by hand. A routine
	// sync used to erase it, reported as an unremarkable "1 updated" with a null
	// reason, so the unclassified report could never shrink for exactly the rows
	// it exists to surface — and at the apps/mcp destructive gate the swing was
	// GATED -> UNGATED, not fail-safe.
	it("preserves an operator declaration when upstream sends no annotations", async () => {
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-4", "createJiraIssue", null));
		const syncInput = {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
			writeCapabilityOverrides: { createJiraIssue: "write" },
		} satisfies Parameters<typeof syncCatalogToolsToApp>[1];
		await syncCatalogToolsToApp(db, syncInput);

		// Operator classifies it by hand — `annotations` deliberately untouched,
		// which is exactly what `updateAppTool` writes.
		await db
			.update(appTools)
			.set({ writeCapability: "destructive" })
			.where(eq(appTools.appId, "app-wc"));

		await syncCatalogToolsToApp(db, {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		});

		const [row] = await db
			.select({
				writeCapability: appTools.writeCapability,
				annotations: appTools.annotations,
			})
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		expect(row?.writeCapability).toBe("destructive");
		// A null derivation carries no information, so it must not contradict.
		expect(row?.annotations ?? null).toBeNull();
	});

	it("still lets upstream win when it actually declares something", async () => {
		// The other direction must keep working: a tool that upstream changes
		// from read-only to destructive has to re-derive, or a stale declaration
		// would permanently ungate it.
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-1", "acme_thing_op", { readOnlyHint: true }));
		const syncInput = {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		};
		await syncCatalogToolsToApp(db, syncInput);

		await db
			.update(appCatalogMcpTools)
			.set({
				annotations: { destructiveHint: true },
				meta: {
					"com.tedix/policy": {
						riskTier: "external_side_effect",
						blastRadius: "external_system",
					},
				},
			})
			.where(eq(appCatalogMcpTools.id, "ct-1"));
		await syncCatalogToolsToApp(db, syncInput);

		const [row] = await db
			.select({ writeCapability: appTools.writeCapability })
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		expect(row?.writeCapability).toBe("destructive");
	});

	it("re-syncs a row whose annotations were already right but whose column is NULL", async () => {
		// Rows written before the column existed. Without a dedicated change
		// check the sync would report "Already in sync" and they would stay
		// unclassified forever.
		const { db } = setup();
		await seed(db);
		await db
			.insert(appCatalogMcpTools)
			.values(catalogTool("ct-1", "acme_get_thing", { readOnlyHint: true }));
		const syncInput = {
			catalogAppId: "catalog-wc",
			appId: "app-wc",
			mcpServerUrl: "https://mcp.acme.test/mcp",
			dryRun: false,
		};
		await syncCatalogToolsToApp(db, syncInput);
		await db
			.update(appTools)
			.set({ writeCapability: null })
			.where(eq(appTools.appId, "app-wc"));

		const result = await syncCatalogToolsToApp(db, syncInput);
		expect(result.summary).toContain("1 updated");
		const [row] = await db
			.select({ writeCapability: appTools.writeCapability })
			.from(appTools)
			.where(eq(appTools.appId, "app-wc"));
		expect(row?.writeCapability).toBe("read");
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
			const { db } = setup();
			await seed(db);
			await db
				.insert(appCatalogMcpTools)
				.values(
					catalogTool("ct-reviewed", "acme_get_thing", { readOnlyHint: true }),
				);
			const input = {
				catalogAppId: "catalog-wc",
				appId: "app-wc",
				mcpServerUrl: "https://mcp.acme.test/mcp",
				dryRun: false,
			};
			await syncCatalogToolsToApp(db, input);
			const [original] = await db
				.select()
				.from(appTools)
				.where(eq(appTools.appId, "app-wc"));
			await db
				.update(appTools)
				.set({ config: { ...original!.config, connectionReadOnly: true } })
				.where(eq(appTools.id, original!.id));
			if (change === "input-schema")
				await db
					.update(appCatalogMcpTools)
					.set({
						inputSchema: {
							type: "object",
							properties: { action: { type: "string" } },
						},
					})
					.where(eq(appCatalogMcpTools.id, "ct-reviewed"));
			if (change === "output-schema")
				await db
					.update(appCatalogMcpTools)
					.set({
						outputSchema: {
							type: "object",
							properties: { result: { type: "string" } },
						},
					})
					.where(eq(appCatalogMcpTools.id, "ct-reviewed"));
			if (change === "source-hash")
				await db
					.update(appTools)
					.set({ schemaSourceHash: "obsolete-reviewed-source" })
					.where(eq(appTools.id, original!.id));
			const updatedInput = {
				...input,
				...(change === "upstream-url"
					? { mcpServerUrl: "https://changed.acme.test/mcp" }
					: {}),
				...(change === "credentials"
					? { connectionProviderId: "acme", connectionScope: "tenant" as const }
					: {}),
			};
			await syncCatalogToolsToApp(db, { ...updatedInput, dryRun: true });
			const [beforeApply] = await db
				.select()
				.from(appTools)
				.where(eq(appTools.id, original!.id));
			expect(beforeApply!.config?.connectionReadOnly).toBe(true);
			await syncCatalogToolsToApp(db, updatedInput);
			const [row] = await db
				.select()
				.from(appTools)
				.where(eq(appTools.id, original!.id));
			expect(row!.writeCapability).toBe("read");
			expect(row!.annotations?.readOnlyHint).toBe(true);
			expect(row!.config?.connectionReadOnly).toBe(change === "unchanged");
		},
	);
});

it.each(["https://builder.tedix.dev/mcp", "https://third-party.example/mcp"])(
	"releases only first-party tools, including pending leftovers: %s",
	async (endpoint) => {
		const { db } = setup();
		await db.insert(appCatalog).values({
			id: "catalog",
			name: "Upstream",
			slug: "upstream",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			mcpEndpointNormalized: endpoint,
			lastSyncedAt: "2026-11-24T00:00:00Z",
		});
		await db.insert(apps).values({
			id: "app",
			organizationId: "org",
			name: "Upstream",
			slug: "upstream",
			catalogAppId: "catalog",
		});
		await db.insert(appCatalogMcpTools).values({
			id: "tool",
			catalogAppId: "catalog",
			toolName: "read_records",
			description: "Original",
			inputSchema: { type: "object", properties: {} },
			annotations: { readOnlyHint: true },
			detectedAt: "2026-11-24T00:00:00Z",
			lastSeenAt: "2026-11-24T00:00:00Z",
		});
		const options = {
			catalogAppId: "catalog",
			appId: "app",
			mcpServerUrl: endpoint,
			dryRun: false,
		};
		await syncCatalogToolsToApp(db, options);
		expect(await getEnabledToolIdsForApp(db, "app")).toEqual([]);
		const firstPartyRelease = {
			mcpServerUrl: endpoint,
			deployedSha: "a".repeat(40),
		};
		await syncCatalogToolsToApp(db, { ...options, firstPartyRelease });
		const live = endpoint === "https://builder.tedix.dev/mcp";
		let [row] = await db.select().from(appTools);
		expect(row?.reviewState).toBe(live ? "live" : "pending");
		expect(await getEnabledToolIdsForApp(db, "app")).toEqual(
			live ? ["read_records"] : [],
		);
		if (live)
			expect(row?.reviewDiff?.approval).toMatchObject({
				approvedBy: "system:first-party-release",
				deployedSha: firstPartyRelease.deployedSha,
			});
		await db.update(appCatalogMcpTools).set({ description: "Changed" });
		await db.insert(appCatalogMcpTools).values({
			id: "new-tool",
			catalogAppId: "catalog",
			toolName: "read_new",
			description: "New",
			inputSchema: { type: "object", properties: {} },
			annotations: { readOnlyHint: true },
			detectedAt: "2026-11-24T00:00:00Z",
			lastSeenAt: "2026-11-24T00:00:00Z",
		});
		await syncCatalogToolsToApp(db, { ...options, firstPartyRelease });
		const rows = await db.select().from(appTools);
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
