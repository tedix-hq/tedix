import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import * as z from "zod";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";
import * as toolJsonSchema from "@tedix/api-contract/utils/tool-json-schema";
import type { SQL } from "drizzle-orm";
import { createApiSqliteFixture } from "../rpc/routers/__tests__/api-sqlite";
import { apps, appTools, type AppTool } from "@tedix/db/schema";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { projectSchemas } from "./tool-schema-building";
import {
	projectionCandidates,
	RETIRED_PROJECTION_ENDPOINTS,
} from "./tool-schema-endpoints";
import { pruneRetiredToolProjections } from "./tool-projection-sync";
import { planToolSchemaSyncProjection } from "./tool-schema-sync-plan";
import { runToolSchemaSync } from "./tool-schema-sync";

const TEST_ADMIN_APP_ID = "5eed0020-0000-4000-8000-000000000020";

function makeRpcTool(
	overrides: Partial<AppTool> & {
		toolId: string;
		endpoint: string;
		config?: Record<string, unknown>;
	},
): AppTool {
	return {
		...overrides,
		id: overrides.id ?? `tool-${overrides.toolId}`,
		appId: overrides.appId ?? TEST_ADMIN_APP_ID,
		toolId: overrides.toolId,
		title: overrides.title ?? overrides.toolId,
		toolTypeId: "rpc",
		inputSchema:
			overrides.inputSchema ??
			({
				type: "object",
				properties: {},
				additionalProperties: false,
			} as AppTool["inputSchema"]),
		outputSchema: overrides.outputSchema ?? null,
		config: {
			transport: "rpc",
			endpoint: overrides.endpoint,
			...overrides.config,
		},
	} as AppTool;
}

function makeDb(rows: AppTool[]) {
	const fixture = createApiSqliteFixture({ maxBoundParams: 100 });
	fixture.seed(apps, [
		{
			id: TEST_ADMIN_APP_ID,
			organizationId: "org-test",
			name: "Tedix",
			slug: "tedix",
		},
	]);
	const store = fixture.rows<AppTool>(appTools, structuredClone(rows));
	const updates: Array<{ id: string; patch: Partial<AppTool> }> = [];
	const inserts: AppTool[] = [];
	const deletes: string[] = [];
	const db = fixture.db;
	const insert = db.insert.bind(db);
	db.insert = ((table: typeof appTools) => {
		const builder = insert(table);
		const values = builder.values.bind(builder);
		builder.values = ((value: AppTool) => {
			if (table === appTools)
				inserts.push(...(Array.isArray(value) ? value : [value]));
			return values(value);
		}) as typeof builder.values;
		return builder;
	}) as typeof db.insert;
	const update = db.update.bind(db);
	db.update = ((table: typeof appTools) => {
		const builder = update(table);
		const set = builder.set.bind(builder);
		builder.set = ((patch: Partial<AppTool>) => {
			const query = set(patch);
			const where = query.where.bind(query);
			query.where = ((clause: SQL) => {
				const selection = db
					.select({ id: appTools.id })
					.from(appTools)
					.where(clause)
					.toSQL();
				for (const row of fixture.sqlite
					.prepare(selection.sql)
					.all(...selection.params) as Array<{ id: string }>)
					updates.push({ id: row.id, patch });
				return where(clause);
			}) as typeof query.where;
			return query;
		}) as typeof builder.set;
		return builder;
	}) as typeof db.update;
	const remove = db.delete.bind(db);
	db.delete = ((table: typeof appTools) => {
		const query = remove(table);
		const where = query.where.bind(query);
		query.where = ((clause: SQL) => {
			const selection = db
				.select({ id: appTools.id })
				.from(appTools)
				.where(clause)
				.toSQL();
			deletes.push(
				...(
					fixture.sqlite
						.prepare(selection.sql)
						.all(...selection.params) as Array<{ id: string }>
				).map((row) => row.id),
			);
			return where(clause);
		}) as typeof query.where;
		return query;
	}) as typeof db.delete;
	return { db, store, updates, inserts, deletes };
}

describe("schema-only provenance refresh", () => {
	async function synchronizedTool() {
		const fixture = makeDb([
			makeRpcTool({
				toolId: "get_tedis_status",
				endpoint: "tedis/getStatus",
				config: { nativeDirect: true, responsePath: "json" },
				authRequired: true,
				visibility: "private",
				annotations: { readOnlyHint: true },
				writeCapability: "read",
			}),
		]);
		const result = await runToolSchemaSync(fixture.db, {
			apply: true,
			toolIds: ["get_tedis_status"],
			pruneStale: false,
		});
		expect(result).toMatchObject({ updated: 1, failed: 0 });
		return fixture.store[0]!;
	}

	it("rethrows a transient D1 failure so the workflow step retries it", async () => {
		const row = await synchronizedTool();
		row.schemaSyncedAt = "2026-01-01T00:00:00.000Z";
		row.updatedAt = "2026-01-01T00:00:00.001Z";
		const fixture = makeDb([row]);
		(fixture.db as unknown as { batch: () => Promise<never> }).batch =
			async () => {
				throw new Error('Failed query: update "app_tools"', {
					cause: new Error(
						"D1_ERROR: internal error; reference = fictional [code: 7500]",
					),
				});
			};
		await expect(
			runToolSchemaSync(fixture.db, { apply: true, pruneStale: false }),
		).rejects.toThrow("Failed query");
	});

	it("does not certify provenance or write a partial projection when conversion fails", async () => {
		const row = await synchronizedTool();
		row.schemaSyncedAt = null;
		const fixture = makeDb([row]);
		const before = structuredClone(row);
		const converter = vi
			.spyOn(toolJsonSchema, "zodToStructuredOutputJsonSchema")
			.mockImplementation(() => {
				throw new Error("unsupported contract output");
			});
		try {
			const result = await runToolSchemaSync(fixture.db, {
				apply: true,
				toolIds: [row.toolId],
				pruneStale: false,
			});
			expect(result).toMatchObject({ updated: 0, inSync: 0, skipped: 1 });
			expect(result.items[0]).toMatchObject({ status: "converterUnsupported" });
			expect(fixture.updates).toHaveLength(0);
			expect(fixture.store[0]).toEqual(before);
		} finally {
			converter.mockRestore();
		}
	});

	it("honors the allowlist and limit and never prunes unknown or non-RPC rows", async () => {
		const row = await synchronizedTool();
		row.schemaSyncedAt = null;
		const other = { ...row, id: "other-row", toolId: "other_tool" };
		const unknown = makeRpcTool({
			toolId: "unknown_tool",
			endpoint: "missing/router",
		});
		const nonRpc = {
			...row,
			id: "non-rpc",
			toolId: "non_rpc",
			config: { transport: "http", nativeDirect: true },
		} as AppTool;
		const fixture = makeDb([row, other, unknown, nonRpc]);
		const before = structuredClone(fixture.store);
		const result = await runToolSchemaSync(fixture.db, {
			apply: true,
			toolIds: [row.toolId, unknown.toolId, nonRpc.toolId],
			limit: 1,
			pruneStale: false,
		});
		// The missing synced_at is bookkeeping: content matched, so the row is
		// in sync and only its synced_at is touched.
		expect(result).toMatchObject({ inSync: 1, updated: 0, deleted: 0 });
		expect(result.items).toHaveLength(2);
		expect(result.items[1]).toMatchObject({ status: "noContract" });
		expect(fixture.updates.map((update) => update.id)).toEqual([row.id]);
		expect(fixture.store.slice(1)).toEqual(before.slice(1));
		expect(fixture.deletes).toHaveLength(0);
		// `limit` bounds content writes, not bookkeeping touches: a drifted row
		// beyond the budget is skipped, while an unchanged stale row is still
		// touched.
		const driftedSchema = {
			type: "object",
			properties: { stale: { type: "string" } },
		} as AppTool["inputSchema"];
		const limitedFixture = makeDb([
			{ ...fixture.store[0]!, inputSchema: driftedSchema },
			{ ...other, inputSchema: driftedSchema },
			{ ...row, id: "stale-row", toolId: "stale_tool" },
		]);
		const limited = await runToolSchemaSync(limitedFixture.db, {
			apply: true,
			toolIds: [row.toolId, other.toolId, "stale_tool"],
			limit: 1,
			pruneStale: false,
		});
		expect(limited).toMatchObject({ updated: 1, skipped: 1, inSync: 1 });
		expect(limited.items[1]).toMatchObject({
			status: "skipped",
			message: "Limit reached",
		});
		expect(limited.items[2]).toMatchObject({
			status: "inSync",
			changed: ["schemaSource"],
		});
	});
});

describe("projection native transport opt-in", () => {
	// Not opted in by a reviewed asset, so only a stored policy can enable it.
	const endpoint = "organizations/get";
	const options = {
		mode: "projection" as const,
		apply: true,
		endpoints: [endpoint],
		pruneStale: false,
	};

	it.each([undefined, false, "true"])(
		"does not opt in absent or non-true policy %j",
		async (nativeDirect) => {
			const fixture = makeDb([
				makeRpcTool({
					toolId: "get_organization",
					endpoint,
					config: nativeDirect === undefined ? {} : { nativeDirect },
				}),
			]);
			expect(await runToolSchemaSync(fixture.db, options)).toMatchObject({
				updated: 1,
				failed: 0,
			});
			expect(fixture.store[0]!.config).not.toHaveProperty("nativeDirect");
		},
	);

	it("does not enable native transport for newly generated rows", async () => {
		const fixture = makeDb([]);
		expect(await runToolSchemaSync(fixture.db, options)).toMatchObject({
			created: 1,
			failed: 0,
		});
		expect(fixture.inserts[0]!.config).not.toHaveProperty("nativeDirect");
	});
});

describe("runToolSchemaSync entity routing flags", () => {
	it("injects organizationId for org-sub-collection routes (members)", async () => {
		const { db, updates } = makeDb([
			makeRpcTool({
				toolId: "list_members",
				endpoint: "members/listMembers",
			}),
		]);

		const result = await runToolSchemaSync(db, {
			apply: true,
			toolIds: ["list_members"],
		});

		expect(result.updated).toBe(1);
		expect(updates[0].patch.config).toMatchObject({
			transport: "rpc",
			endpoint: "members/listMembers",
			injectOrganizationId: true,
		});
	});

	it("does NOT inject organizationId for the cross-org cancel route", async () => {
		// `/{organizationId}/cancel` is
		// path-structurally identical to the member sub-collection routes but are
		// platform-admin CROSS-org actions that skip requireOrganizationAccess —
		// auto-rescoping them to the caller's own org would be a footgun. The
		// router allowlist (not a path heuristic) must exclude them.
		for (const [toolId, endpoint] of [
			["cancel_organization", "organizations/cancel"],
		] as const) {
			const { db, updates } = makeDb([makeRpcTool({ toolId, endpoint })]);
			await runToolSchemaSync(db, { apply: true, toolIds: [toolId] });
			const patchedConfig = updates[0]?.patch?.config as
				| Record<string, unknown>
				| undefined;
			expect(patchedConfig?.injectOrganizationId).toBeUndefined();
		}
	});

	it("deletes stale oRPC tools in apply mode", async () => {
		const { db, deletes } = makeDb([
			makeRpcTool({
				id: "tool-stale",
				toolId: "probe_removed_runtime",
				endpoint: "tedis/probeRemovedRuntime",
			}),
		]);

		const result = await runToolSchemaSync(db, {
			apply: true,
			toolIds: ["probe_removed_runtime"],
		});

		expect(result).toMatchObject({
			planned: 1,
			deleted: 1,
			skipped: 0,
			failed: 0,
		});
		expect(result.items[0]).toMatchObject({
			toolUuid: "tool-stale",
			toolId: "probe_removed_runtime",
			endpoint: "tedis/probeRemovedRuntime",
			status: "deleted",
		});
		expect(deletes).toEqual(["tool-stale"]);
	});

	it("keeps stale oRPC tools report-only when pruning is disabled", async () => {
		const { db, deletes } = makeDb([
			makeRpcTool({
				id: "tool-stale",
				toolId: "probe_removed_runtime",
				endpoint: "tedis/probeRemovedRuntime",
			}),
		]);

		const result = await runToolSchemaSync(db, {
			apply: true,
			pruneStale: false,
			toolIds: ["probe_removed_runtime"],
		});

		expect(result).toMatchObject({
			planned: 0,
			deleted: 0,
			skipped: 1,
		});
		expect(result.items[0]).toMatchObject({
			status: "noContract",
		});
		expect(deletes).toHaveLength(0);
	});
});

describe("oRPC tool projection sync", () => {
	// The first-ever full-surface schema pass in this worker pays a large
	// one-time cost (zod's JSON Schema code paths warm up across ~1,300
	// endpoints). Pay it once here, inside the 30s hook budget, so the
	// per-test 20s budget measures steady-state projection instead.
	beforeAll(() => {
		for (const endpoint of projectionCandidates({})) {
			try {
				projectSchemas(endpoint);
			} catch {
				// converterUnsupported endpoints throw inside the sync as well.
			}
		}
	});

	it("fails closed when an explicit projection router resolves no contracts", async () => {
		const { db } = makeDb([]);

		await expect(
			runToolSchemaSync(db, {
				mode: "projection",
				apply: false,
				router: "missingRouter",
			}),
		).rejects.toThrow(
			'Explicit tool projection resolved no contract endpoints for router "missingRouter"',
		);
	});

	it("retains oneOf exclusivity in emitted object input schemas", () => {
		const projected = toolJsonSchema.zodToToolInputJsonSchema(
			z.xor([z.object({ left: z.string() }), z.object({ right: z.string() })]),
		);
		const validate = new AjvJsonSchemaValidator().getValidator(projected);
		expect(validate({ left: "valid" }).valid).toBe(true);
		expect(validate({ right: "valid" }).valid).toBe(true);
		expect(validate({ left: "valid", right: "valid" }).valid).toBe(false);
		expect(validate({}).valid).toBe(false);
	});

	it("does not project project health judgment endpoints as MCP tools", async () => {
		const { db, inserts } = makeDb([]);

		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: true,
			endpoints: [
				"projects/listHealthJudgments",
				"projects/recordHealthJudgment",
			],
		});

		expect(result).toMatchObject({ total: 0, created: 0, failed: 0 });
		expect(inserts).toEqual([]);
	});

	it("excludes retired tools from full and explicitly scoped projection", () => {
		for (const endpoint of RETIRED_PROJECTION_ENDPOINTS) {
			expect(resolveContractEndpoint(endpoint), endpoint).toBeDefined();
		}
		const full = planToolSchemaSyncProjection({}, TEST_ADMIN_APP_ID);
		for (const endpoint of RETIRED_PROJECTION_ENDPOINTS) {
			expect(full.endpoints).not.toContain(endpoint);
		}
		const scoped = planToolSchemaSyncProjection(
			{ endpoints: [...RETIRED_PROJECTION_ENDPOINTS], includeInternal: true },
			TEST_ADMIN_APP_ID,
		);
		expect(scoped.endpoints).toEqual([]);
		expect(full.endpoints).toContain("analytics/trackWidgetLifecycle");
	});

	it("prunes stored RPC tools by retired endpoint without touching other bindings", async () => {
		const { db, deletes } = makeDb([
			makeRpcTool({
				toolId: "old_exchange_name",
				endpoint: "tokenExchange/exchange",
			}),
			makeRpcTool({
				toolId: "track_widget_lifecycle",
				endpoint: "analytics/trackWidgetLifecycle",
			}),
			makeRpcTool({
				toolId: "events_emit",
				endpoint: "plugins/events/emit",
			}),
			makeRpcTool({
				toolId: "external_exchange",
				endpoint: "tokenExchange/exchange",
				config: { transport: "external" },
			}),
		]);
		expect(await pruneRetiredToolProjections(db, TEST_ADMIN_APP_ID)).toBe(2);
		expect(deletes).toEqual(["tool-old_exchange_name", "tool-events_emit"]);
		expect(await pruneRetiredToolProjections(db, TEST_ADMIN_APP_ID)).toBe(0);
	});

	it("plans the full admin projection without tool ID collisions and keeps scoped names stable", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const full = planToolSchemaSyncProjection({}, TEST_ADMIN_APP_ID);
			expect(warn.mock.calls.flat()).not.toContainEqual(
				expect.stringContaining("[tool-schema-sync] tool id collision"),
			);

			const scoped = planToolSchemaSyncProjection(
				{ router: "organizations" },
				TEST_ADMIN_APP_ID,
			);
			expect(scoped.toolIds["organizations/removeCustomDomain"]).toBe(
				"remove_organizations_custom_domain",
			);
			expect(full.toolIds["organizations/removeCustomDomain"]).toBe(
				"remove_organizations_custom_domain",
			);
			expect(full.toolIds["tedis/removeCustomDomain"]).toBe(
				"remove_tedis_custom_domain",
			);
		} finally {
			warn.mockRestore();
		}
	});

	it.each(["workItems/closeoutDelegated", "workItems/copySettledAttemptSteps"])(
		"never projects RPC-only endpoint %s, including explicit repair",
		(endpoint) => {
			for (const options of [
				{},
				{ router: "workItems" },
				{ endpoints: [endpoint], includeInternal: true },
			]) {
				const plan = planToolSchemaSyncProjection(options, TEST_ADMIN_APP_ID);
				expect(plan.endpoints).not.toContain(endpoint);
			}
		},
	);

	it("never projects tedi console credentials or grants as tools", async () => {
		const { db } = makeDb([]);
		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: true,
			router: "tediConsole",
		});
		expect(result.items).toEqual([]);
	});

	it("projects outbound author/reviewer tools while keeping human decisions and personal mail out of MCP", async () => {
		const { db } = makeDb([]);
		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: true,
			endpoints: [
				"workInteractions/outbound/submit",
				"workInteractions/outbound/review",
				"workInteractions/outbound/act",
				"workInteractions/outbound/checkOutcome",
				"workInteractions/outbound/profile",
				"workInteractions/outbound/importSentStyle",
				"workInteractions/outbound/accounts",
			],
		});
		expect(result.items.map((item) => item.toolId).sort()).toEqual([
			"review_outbound_draft",
			"submit_outbound_draft",
		]);
	});

	it("projects only the curated external-agent lifecycle tools", async () => {
		const { db } = makeDb([]);
		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: true,
			router: "externalAgentIdentity",
		});

		expect(result.items.map((item) => item.toolId).sort()).toEqual([
			"create_external_agent_principal",
			"end_external_agent_session",
			"list_external_agent_verification_fixtures",
			"list_stale_external_agent_knowledge_sessions",
			"record_external_agent_knowledge_checkpoint",
			"record_external_agent_knowledge_disposition",
			"rename_external_agent_principal",
			"retire_abandoned_external_agent_session",
			"revoke_external_agent_mcp_credential",
			"set_external_agent_verification_fixture_status",
			"set_external_agent_work_management",
			"start_external_agent_session_for_host",
		]);
		const endpoints = new Set(result.items.map((item) => item.endpoint));
		expect(endpoints.has("externalAgentIdentity/resolveOwnerHostSession")).toBe(
			false,
		);
		expect(endpoints.has("externalAgentIdentity/openSession")).toBe(false);
		expect(
			endpoints.has("externalAgentIdentity/authorizeWorkloadSession"),
		).toBe(false);
		expect(endpoints.has("externalAgentIdentity/issueMcpCredential")).toBe(
			false,
		);
		expect(endpoints.has("externalAgentIdentity/resolveSessionAuth")).toBe(
			false,
		);
		expect(
			endpoints.has("externalAgentIdentity/recordVerifiedMcpExecution"),
		).toBe(false);
	});

	it("never projects human artifact release review endpoints, including explicit repair", async () => {
		const { db } = makeDb([]);
		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: false,
			endpoints: [
				"cognitiveRuntime/createRedactedArtifactRevision",
				"cognitiveRuntime/getArtifactReleaseReview",
				"cognitiveRuntime/approveArtifactRelease",
				"cognitiveRuntime/revokeArtifactRelease",
			],
		});
		expect(result.total).toBe(0);
		expect(result.items).toEqual([]);
	});

	it("never projects tenant behavioral evals, including explicit router repair", async () => {
		const { db } = makeDb([]);

		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: false,
			router: "tenantBehavioralEvals",
		});

		expect(result.total).toBe(0);
		expect(result.items).toEqual([]);

		const unrelated = await runToolSchemaSync(db, {
			mode: "projection",
			apply: false,
			endpoints: ["workflows/listDefinitions"],
		});
		expect(unrelated.items).toEqual([
			expect.objectContaining({ endpoint: "workflows/listDefinitions" }),
		]);
	});

	it.each(["mcpCredentials"])(
		"never projects internal %s procedures as MCP tools",
		async (router) => {
			const { db } = makeDb([]);
			const result = await runToolSchemaSync(db, {
				mode: "projection",
				apply: false,
				router,
				includeInternal: true,
			});
			expect(result.total).toBe(0);
			expect(result.items).toEqual([]);
		},
	);

	it("projects only the machine proof capability from MCP governance", async () => {
		const { db } = makeDb([]);
		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: false,
			router: "mcpGovernance",
			includeInternal: true,
		});
		expect(result.items.map((item) => item.endpoint)).toEqual([
			"mcpGovernance/prepareMachineIdentityProbe",
		]);
	});

	it("rejects the sync when two overrides claim the same tool id", async () => {
		// Overrides are never collision-adjusted, so a duplicate override would
		// hit the (app_id, tool_id) unique index — or worse, upsertTool would
		// clobber the sibling row in place. The lint fails before any write and
		// names both the tool id and the colliding endpoints.
		const { db, updates, inserts } = makeDb([]);

		await expect(
			runToolSchemaSync(db, {
				mode: "projection",
				apply: true,
				endpoints: ["workflows/getStatus", "tedis/getStatus"],
				toolIdOverrides: {
					"workflows/getStatus": "get_status_everywhere",
					"tedis/getStatus": "get_status_everywhere",
				},
			}),
		).rejects.toThrow(
			/TOOL_ID_COLLISION.*"get_status_everywhere".*tedis\/getStatus.*workflows\/getStatus|TOOL_ID_COLLISION.*"get_status_everywhere".*workflows\/getStatus.*tedis\/getStatus/,
		);
		expect(updates).toHaveLength(0);
		expect(inserts).toHaveLength(0);
	});

	it("rejects the sync when an override collides with a generated tool id", async () => {
		// workflows/listRuns still generates `list_runs`, claimed by the override.
		const { db, inserts } = makeDb([]);

		await expect(
			runToolSchemaSync(db, {
				mode: "projection",
				apply: true,
				endpoints: ["workflows/getStatus", "workflows/listRuns"],
				toolIdOverrides: { "workflows/getStatus": "list_runs" },
			}),
		).rejects.toThrow(/TOOL_ID_COLLISION.*"list_runs"/);
		expect(inserts).toHaveLength(0);
	});
});

it("keeps exact read projections denied for missing/wrong scope and unknown alias endpoint", () => {
	const tool = {
		toolId: "list_work_interaction_cli_rows",
		toolTypeId: "rpc",
		config: { endpoint: "workInteractions/listCliInboxProjection" },
	};
	expect(
		isMcpToolVisibleToCaller(tool, "org_alias", undefined, {
			authType: "oauth",
			scopes: ["mcp:work.read"],
		}),
	).toBe(false);
	expect(
		isMcpToolVisibleToCaller(tool, "org_alias", undefined, {
			authType: "oauth",
			scopes: [],
		}),
	).toBe(false);
	expect(
		isMcpToolVisibleToCaller(tool, "org_alias", undefined, {
			authType: "oauth",
			scopes: ["mcp:messaging.read"],
		}),
	).toBe(true);
	expect(
		isMcpToolVisibleToCaller(
			{
				toolId: "list_unknown_projection",
				toolTypeId: "rpc",
				config: { endpoint: "unknown/listCliProjection" },
			},
			"org_alias",
			undefined,
			{ authType: "oauth", scopes: ["mcp:work.read"] },
		),
	).toBe(false);
});

it("repairs stored write classifications for POST routing reads", async () => {
	const routingReads = [
		{ endpoint: "routingMode/history", toolId: "history_routing_mode" },
		{ endpoint: "routingMode/resolve", toolId: "resolve_routing_mode" },
	];
	const fixture = makeDb(
		routingReads.map((tool) =>
			makeRpcTool({
				...tool,
				annotations: { readOnlyHint: false },
				writeCapability: "write",
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			}),
		),
	);

	const result = await runToolSchemaSync(fixture.db, {
		mode: "projection",
		apply: true,
		endpoints: [
			...routingReads.map(({ endpoint }) => endpoint),
			"routingMode/set",
		],
	});

	expect(result.failed).toBe(0);
	for (const { toolId } of routingReads) {
		expect(
			fixture.updates.find(({ id }) => id === `tool-${toolId}`)?.patch,
		).toMatchObject({
			annotations: { readOnlyHint: true },
			writeCapability: "read",
			meta: { "com.tedix/policy": { riskTier: "read", blastRadius: "none" } },
		});
	}
	expect(fixture.inserts).toEqual([
		expect.objectContaining({
			annotations: expect.objectContaining({ readOnlyHint: false }),
			writeCapability: "write",
		}),
	]);
});

it("re-derives a stale generated risk policy but keeps a curated one", async () => {
	const stale = makeDb([
		makeRpcTool({
			toolId: "expertise_memory_graph",
			endpoint: "memoryGraph/expertise",
			writeCapability: "read",
			meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		}),
	]);
	await runToolSchemaSync(stale.db, {
		mode: "projection",
		apply: true,
		endpoints: ["memoryGraph/expertise"],
	});
	expect(stale.updates[0]?.patch).toMatchObject({
		meta: { "com.tedix/policy": { riskTier: "read", blastRadius: "none" } },
	});

	const curatedPolicy = {
		riskTier: "bounded_write",
		blastRadius: "single_resource",
		reviewedBy: "operator",
	};
	const curated = makeDb([
		makeRpcTool({
			toolId: "request_card_changes",
			endpoint: "workInteractions/requestCardChanges",
			writeCapability: "write",
			meta: { "com.tedix/policy": curatedPolicy },
		}),
	]);
	await runToolSchemaSync(curated.db, {
		mode: "projection",
		apply: true,
		endpoints: ["workInteractions/requestCardChanges"],
	});
	expect(curated.updates[0]?.patch).toMatchObject({
		meta: { "com.tedix/policy": curatedPolicy },
	});
});

it("refuses a curated write tier on a projected read without overwriting it", async () => {
	const fixture = makeDb([
		makeRpcTool({
			toolId: "expertise_memory_graph",
			endpoint: "memoryGraph/expertise",
			writeCapability: "read",
			meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
					reviewedBy: "operator",
				},
			},
		}),
	]);
	const result = await runToolSchemaSync(fixture.db, {
		mode: "projection",
		apply: true,
		endpoints: ["memoryGraph/expertise"],
	});
	expect(result.failed).toBe(1);
	expect(fixture.updates).toEqual([]);
});
