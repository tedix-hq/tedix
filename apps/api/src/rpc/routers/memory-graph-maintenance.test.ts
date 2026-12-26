import {
	getGraphProjectionHighWater,
	readGraphProjectionBatch,
} from "@tedix/db/queries/graph-projection/lease-cursor";
import {
	auditEvents,
	graphProjectionConsumers,
	graphProjectionOutbox,
	memoryFacts,
	organizations,
} from "@tedix/db/schema-pg/core";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { type GraphProjectionMaintenanceRun } from "@tedix/db/schema/graph-projection";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	getGraphClient,
	runCypherWithParams,
} from "../../integrations/graph-db/client";
import { repairGraphProjectionCore } from "../../services/graph-projection-repair";
import { compareGraphRecords } from "../../services/graph-record-repair";
import type { BaseContext } from "../orpc";
import {
	graphGdsTaskFromRun,
	graphGdsTaskId,
	validateGraphGdsMaintenanceRequest,
} from "./memory-graph/graph-gds-tasks";
import {
	graphMaintenance,
	graphRepairRecords,
} from "./memory-graph/graph-maintenance";
import { graphSync } from "./memory-graph/graph-sync";
import { requireGraphMaintenanceAuthority } from "./memory-graph/policy-operations";

vi.mock("../../integrations/graph-db/client", () => ({
	createGraphWriter: () => ({}),
	getGraphClient: vi.fn(() => ({ isHealthy: async () => true })),
	runCypherWithParams: vi.fn(),
}));

vi.mock(
	import("../../services/graph-projection-schema"),
	async (importOriginal) => ({
		...(await importOriginal()),
		ensureGraphProjectionSchema: async () => {},
	}),
);

vi.mock(
	import("../../services/graph-projection-repair"),
	async (importOriginal) => ({
		...(await importOriginal()),
		repairGraphProjectionCore: vi.fn(),
	}),
);

it("persists the actor, organization and removal count only when orphan cleanup deletes facts", async () => {
	const core = await migratedCoreFixture();

	const db = core.db;
	const organizationId = "00000000-0000-4000-8000-000000000501";
	const client = createRouterClient(
		{ graph: { maintenance: graphMaintenance } },
		{
			context: {
				db,
				organizationId,
				authType: "user",
				userRole: "owner",
				userId: "owner",
				user: { sub: "owner", permissions: ["tedis:update"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL(
					"https://api.tedix.test/rpc/memoryGraph/graph/maintenance",
				),
			} as BaseContext,
		},
	);
	vi.mocked(runCypherWithParams)
		.mockResolvedValueOnce([{ removed: 3 }])
		.mockResolvedValueOnce([{ removed: 0 }]);

	await expect(
		client.graph.maintenance({ operations: ["orphan_cleanup"] }),
	).resolves.toMatchObject({ orphansRemoved: 3 });
	await expect(
		client.graph.maintenance({ operations: ["orphan_cleanup"] }),
	).resolves.toMatchObject({ orphansRemoved: 0 });
	expect(await db.select().from(auditEvents)).toEqual([
		expect.objectContaining({
			organizationId,
			actorId: "owner",
			actorType: "user",
			action: "graph.orphan_cleanup",
			resourceType: "memory_graph",
			metadata: { orphansRemoved: 3 },
		}),
	]);
});

it("reports unavailable maintenance when the graph database is not configured", async () => {
	vi.mocked(getGraphClient).mockReturnValueOnce(null);
	const client = createRouterClient(graphMaintenance, {
		context: {
			organizationId: "00000000-0000-4000-8000-000000000501",
			authType: "user",
			userRole: "owner",
			userId: "owner",
			user: { sub: "owner", permissions: ["tedis:update"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" },
			url: new URL("https://api.tedix.test/memory/graph/maintenance"),
		} as BaseContext,
	});
	await expect(client({ operations: ["stats"] })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
});

it("returns CONFLICT when a second repair runs for the same organization", async () => {
	const core = await migratedCoreFixture();

	const repairStarted = Promise.withResolvers<void>();
	const finishRepair = Promise.withResolvers<void>();
	vi.mocked(repairGraphProjectionCore).mockImplementationOnce(async () => {
		repairStarted.resolve();
		await finishRepair.promise;
		return {
			checkpoint: { phase: "domains", cursor: null },
			pagesProcessed: 1,
			domainsProjected: 0,
			factsProjected: 0,
			edgesProjected: 0,
			projectedByKind: {},
			canonicalD1QueriesUsed: 1,
			stoppedReason: "max_pages",
		};
	});

	const client = createRouterClient(
		{ graphSync },
		{
			context: {
				db: core.db,
				organizationId: "00000000-0000-4000-8000-000000000501",
				authType: "user",
				userRole: "owner",
				userId: "owner",
				user: { sub: "owner", permissions: ["tedis:update"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/memory/graph/sync"),
			} as BaseContext,
		},
	);

	const firstRepair = client.graphSync({ maxPages: 1 });
	try {
		await Promise.race([
			repairStarted.promise,
			firstRepair.then(() => {
				throw new Error("The first repair finished before reaching the pause");
			}),
		]);
		await expect(client.graphSync({ maxPages: 1 })).rejects.toMatchObject({
			code: "CONFLICT",
		});
	} finally {
		finishRepair.resolve();
		await firstRepair;
	}
});

function completedRun(
	result: GraphProjectionMaintenanceRun["result"],
): GraphProjectionMaintenanceRun {
	return {
		id: "graph-gds-1",
		runtimeEnvironment: "production",
		organizationId: "org-1",
		operation: "gds_refresh",
		idempotencyKey: "stable-key",
		requestFingerprint: "gds_refresh:v1",
		workflowId: "graph-gds-1",
		status: "completed",
		result,
		error: null,
		cancelReason: null,
		cancelRequestedAt: null,
		createdAt: "2026-07-28T00:00:00.000Z",
		startedAt: "2026-07-28T00:00:01.000Z",
		completedAt: "2026-07-28T00:01:00.000Z",
		updatedAt: "2026-07-28T00:01:00.000Z",
	};
}

describe("graph GDS maintenance task invariants", () => {
	it("requires reindex to be isolated and caller-idempotent", () => {
		expect(() =>
			validateGraphGdsMaintenanceRequest({
				operations: ["reindex", "stats"],
				idempotencyKey: "key-1",
			}),
		).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
		expect(() =>
			validateGraphGdsMaintenanceRequest({ operations: ["reindex"] }),
		).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
		expect(() =>
			validateGraphGdsMaintenanceRequest({
				operations: ["reindex"],
				idempotencyKey: "key-1",
			}),
		).not.toThrow();
	});

	it("separates deterministic task ids by environment and organization", async () => {
		const production = await graphGdsTaskId(
			"production",
			"org-1",
			"stable-key",
		);
		await expect(
			graphGdsTaskId("production", "org-1", "stable-key"),
		).resolves.toBe(production);
		await expect(
			graphGdsTaskId("staging", "org-1", "stable-key"),
		).resolves.not.toBe(production);
		await expect(
			graphGdsTaskId("production", "org-2", "stable-key"),
		).resolves.not.toBe(production);
	});

	it("fails closed for incomplete or cross-organization receipts", () => {
		for (const receipt of [
			{ operation: "gds_refresh", organizationId: "org-1" },
			{
				operation: "gds_refresh",
				organizationId: "org-2",
				watermark: 42,
				epoch: "epoch-1",
			},
		]) {
			expect(graphGdsTaskFromRun(completedRun(receipt))).toMatchObject({
				status: "failed",
				result: null,
				error: expect.stringMatching(/\S/),
			});
		}
	});

	it("admits only replayable owner, API-key, or scoped tedi authority", () => {
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "service-binding",
			} as never),
		).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "tedi",
				tediId: "tedi-1",
				tediScopes: ["mcp:memory.admin"],
			} as never),
		).not.toThrow();
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "apikey",
				apiKey: { scopes: ["mcp:memory.admin"] },
			} as never),
		).not.toThrow();
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "apikey",
				apiKey: { scopes: ["mcp:memory.admin"] },
				externalAgentPrincipalId: "agent-1",
			} as never),
		).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
	});
});

describe("single graph record repair", () => {
	const organizationId = "org";

	/** Postgres facts next to a graph that holds only fact ids. */
	async function factsFixture() {
		const { db } = await migratedCoreFixture();
		await db
			.insert(organizations)
			.values({ id: organizationId, name: "Org", slug: "org" });
		const graph = new Set<string>();
		const hooks: { afterFirstRead?: () => Promise<void> } = {};
		vi.mocked(runCypherWithParams).mockImplementation(
			async (_env, query, params) => {
				const rows = query.includes("UNWIND")
					? (params.ids as string[])
							.filter((id) => graph.has(id))
							.map((id) => ({ id }))
					: [...graph]
							.sort()
							.filter((id) => id > String(params.after))
							.slice(0, Number(params.limit))
							.map((id) => ({ id, createdAt: null }));
				const after = hooks.afterFirstRead;
				hooks.afterFirstRead = undefined;
				await after?.();
				return rows;
			},
		);
		const addFacts = (...ids: string[]) =>
			db.insert(memoryFacts).values(
				ids.map((id) => ({
					id,
					organizationId,
					content: id,
					factType: "technical" as const,
				})),
			);
		/** Marks every event so far as applied, whatever the graph holds. */
		const drained = async () => {
			const lastProjectedSequence = await getGraphProjectionHighWater(
				db,
				organizationId,
			);
			await db
				.insert(graphProjectionConsumers)
				.values({
					organizationId,
					lastProjectedSequence,
					updatedAt: "2026-12-26T00:00:00.000Z",
				})
				.onConflictDoUpdate({
					target: graphProjectionConsumers.organizationId,
					set: { lastProjectedSequence },
				});
			return lastProjectedSequence;
		};
		const client = createRouterClient(
			{ repairRecords: graphRepairRecords },
			{
				context: {
					db,
					organizationId,
					authType: "user",
					userRole: "owner",
					userId: "owner",
					user: { sub: "owner", permissions: ["tedis:update"] },
					headers: new Headers(),
					env: { ENVIRONMENT: "test" } as CloudflareEnv,
					url: new URL("https://api.tedix.test/memory/graph/records/repair"),
				} as BaseContext,
			},
		);
		return { db, graph, hooks, addFacts, drained, client };
	}

	it("lists every missing and extra id across pages without writing", async () => {
		const { db, graph, addFacts, drained } = await factsFixture();
		await addFacts("a", "b", "c", "d", "e");
		await drained();
		for (const id of ["a", "c", "e", "ghost-1", "ghost-2"]) graph.add(id);
		const before = await db.select().from(graphProjectionOutbox);
		const result = await compareGraphRecords({
			db,
			env: {} as CloudflareEnv,
			organizationId,
			kind: "fact",
			pageSize: 2,
		});
		expect(result).toMatchObject({
			missing: [{ id: "b" }, { id: "d" }],
			extra: [{ id: "ghost-1" }, { id: "ghost-2" }],
			pending: [],
			scanned: { canonical: 5, graph: 5 },
			nextCursor: null,
		});
		expect(await db.select().from(graphProjectionOutbox)).toEqual(before);
	});

	it("does not report records that change during the comparison", async () => {
		const { db, graph, hooks, addFacts, drained, client } =
			await factsFixture();
		await addFacts("drained-late", "still-missing", "deleted-late");
		graph.add("deleted-late");
		await drained();
		await addFacts("event-waiting");
		hooks.afterFirstRead = async () => {
			graph.add("drained-late");
			await db.delete(memoryFacts).where(eq(memoryFacts.id, "deleted-late"));
		};
		const { comparison, pending } = await client.repairRecords({
			kind: "fact",
		});
		expect(comparison).toMatchObject({
			missing: [{ id: "still-missing" }],
			extra: [],
		});
		expect(pending.sort()).toEqual(["deleted-late", "event-waiting"]);
	});

	it("queues only the named records that still differ", async () => {
		const { db, graph, addFacts, drained, client } = await factsFixture();
		await addFacts("missing", "present", "canonical");
		const cursor = await drained();
		for (const id of ["present", "canonical", "ghost"]) graph.add(id);
		const named = {
			kind: "fact" as const,
			mode: "apply" as const,
			missing: ["missing", "present", "never-existed"],
			extra: [{ id: "ghost" }, { id: "canonical" }],
		};
		expect(await client.repairRecords(named)).toEqual({
			comparison: null,
			repair: {
				queued: { upserts: ["missing"], deletes: ["ghost"] },
				unchanged: ["present", "never-existed", "canonical"],
			},
			pending: [],
		});
		const queued = await readGraphProjectionBatch(db, organizationId, cursor);
		expect(
			queued.map(({ entityKind, entityId, operation }) => ({
				entityKind,
				entityId,
				operation,
			})),
		).toEqual([
			{ entityKind: "fact", entityId: "missing", operation: "upsert" },
			{ entityKind: "fact", entityId: "ghost", operation: "delete" },
		]);
		expect(await db.select().from(auditEvents)).toEqual([
			expect.objectContaining({ action: "graph.records_repair_queued" }),
		]);
		// A repeated call finds both events waiting and queues nothing more.
		expect(await client.repairRecords(named)).toMatchObject({
			repair: { queued: { upserts: [], deletes: [] } },
			pending: expect.arrayContaining(["missing", "ghost"]),
		});
	});
});
