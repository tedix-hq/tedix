import {
	getGraphProjectionHighWater,
	readGraphProjectionBatch,
} from "@tedix/db/queries/graph-projection/lease-cursor";
import { auditEvents, organizations } from "@tedix/db/schema-pg/tables/access";
import {
	graphProjectionConsumers,
	graphProjectionOutbox,
	memoryDomains,
	memoryEdges,
	memoryFacts,
} from "@tedix/db/schema-pg/tables/memory";
import { tediRationaleRecords } from "@tedix/db/schema-pg/tables/tedis";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { type GraphProjectionMaintenanceRun } from "@tedix/db/schema/graph-projection";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	getGraphClient,
	runCypherWithParams,
} from "../../integrations/graph-db/client";
import { repairGraphProjectionCore } from "../../services/graph-projection-repair";
import type { GraphRecordCopy } from "../../integrations/graph-record-reads";
import { hydrateDirectDrainBatch } from "../../services/graph-projection-hydrate";
import { compareGraphRecords } from "../../services/graph-record-repair";
import type { BaseContext } from "../orpc";
import {
	graphGdsTaskFromRun,
	graphGdsTaskId,
	validateGraphGdsMaintenanceRequest,
} from "./memory-graph/graph-gds-tasks";
import {
	graphMaintenance,
	graphRecoverFacts,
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

describe("graph fact recovery", () => {
	const organizationId = "org";
	const TEXT = "text only the graph holds";

	/** A fact node as the graph update writes it. */
	const graphFact = (
		id: string,
		values: Record<string, unknown> = {},
		relationships: GraphRecordCopy["relationships"] = [],
	): GraphRecordCopy => ({
		id,
		properties: {
			id,
			orgId: organizationId,
			tediId: "tedi",
			domainId: "domain",
			content: TEXT,
			summary: "summary",
			factType: "technical",
			confidence: 0.73,
			priority: "core",
			visibility: "private",
			accessCount: 4,
			usageCount: 2,
			createdAt: "2026-10-02 08:00:00",
			updatedAt: "2026-10-03 09:00:00",
			projectionEpoch: "old",
			...values,
		},
		relationships,
	});
	const link = (
		id: string,
		direction: "outgoing" | "incoming",
		other: string,
	): GraphRecordCopy["relationships"][number] => ({
		graphId: `graph:${id}`,
		type: "SUPERSEDES",
		direction,
		properties: {
			id,
			orgId: organizationId,
			relationType: "supersedes",
			strength: 0.9,
			updatedAt: "2026-10-03 09:30:00",
			projectionEpoch: "old",
		},
		other: { labels: ["Fact"], id: other },
	});

	async function recoveryFixture(graph: GraphRecordCopy[]) {
		const { db } = await migratedCoreFixture();
		await seedCoreOrganizations(db, organizationId, "other");
		await seedCoreTedi(db, organizationId, "tedi");
		await db
			.insert(memoryDomains)
			.values({ id: "domain", organizationId, name: "Domain" });
		await db.insert(memoryFacts).values([
			{
				id: "canonical",
				organizationId,
				content: "canonical text",
				factType: "technical",
			},
			{
				id: "foreign",
				organizationId: "other",
				content: "foreign text",
				factType: "technical",
			},
		]);
		vi.mocked(runCypherWithParams).mockImplementation(
			async (_env, _query, params) =>
				graph.filter((fact) => (params.ids as string[]).includes(fact.id)),
		);
		const objects = new Map<string, Uint8Array>();
		const R2_BUCKET = {
			async put(key: string, body: Uint8Array, options: R2PutOptions) {
				const { etagDoesNotMatch } = options.onlyIf as R2Conditional;
				if (etagDoesNotMatch === "*" && objects.has(key)) return null;
				objects.set(key, body);
				return {};
			},
			async get(key: string) {
				const body = objects.get(key);
				return body ? { arrayBuffer: async () => body.slice().buffer } : null;
			},
		};
		const clientFor = (organization: string) =>
			createRouterClient(
				{ recoverFacts: graphRecoverFacts },
				{
					context: {
						db,
						organizationId: organization,
						authType: "user",
						userRole: "owner",
						userId: "owner",
						user: { sub: "owner", permissions: ["tedis:update"] },
						headers: new Headers(),
						env: { ENVIRONMENT: "test", R2_BUCKET } as unknown as CloudflareEnv,
						url: new URL("https://api.tedix.test/memory/graph/facts/recover"),
					} as BaseContext,
				},
			).recoverFacts;
		const recover = clientFor(organizationId);
		const save = async (...factIds: string[]) => {
			const { save } = await recover({ mode: "save", factIds });
			return { objectKey: save!.object!.key, sha256: save!.object!.sha256 };
		};
		const readAll = async () => ({
			facts: await db.select().from(memoryFacts),
			edges: await db.select().from(memoryEdges),
			outbox: await db.select().from(graphProjectionOutbox),
		});
		return { db, objects, clientFor, recover, save, readAll };
	}

	it("saves facts with their links once and returns no text", async () => {
		const { objects, recover, readAll } = await recoveryFixture([
			graphFact("a", {}, [link("a-b", "outgoing", "b")]),
			graphFact("b", { tediId: undefined }, [link("a-b", "incoming", "a")]),
		]);
		const before = await readAll();
		const input = { mode: "save" as const, factIds: ["a", "b", "gone"] };
		const first = await recover(input);
		expect(first.save).toMatchObject({
			object: { created: true },
			found: ["a", "b"],
			notFound: ["gone"],
			relationshipCounts: { SUPERSEDES: 1 },
			emptyProperties: { tediId: 1, validTo: 2, archivedAt: 2 },
		});
		expect(JSON.stringify(first)).not.toContain(TEXT);
		const [stored] = objects.values();
		expect(new TextDecoder().decode(stored)).toContain(TEXT);

		const second = await recover(input);
		expect(second.save?.object).toEqual({
			...first.save!.object,
			created: false,
		});
		expect(objects.size).toBe(1);
		expect([...objects.values()][0]).toBe(stored);
		expect(await readAll()).toEqual(before);
	});

	it("inserts what is missing, names what it refuses and changes nothing else", async () => {
		const { db, recover, save, readAll } = await recoveryFixture([
			graphFact("lost", {}, [
				link("lost-canonical", "outgoing", "canonical"),
				link("second-lost", "incoming", "second"),
				link("lost-orphan", "outgoing", "orphan"),
			]),
			graphFact("second", { archivedAt: "2026-10-04 00:00:00" }),
			graphFact("canonical", { content: "graph text" }),
			graphFact("foreign"),
			graphFact("orphan", { tediId: "deleted-tedi" }),
			graphFact("homeless", { domainId: "deleted-domain" }),
			graphFact("odd", { visibility: "everyone" }),
			graphFact("detached", { tediId: undefined }, [
				{
					graphId: "graph:owner",
					type: "OWNED_BY",
					direction: "outgoing",
					properties: {},
					other: { labels: ["Tedi"], id: "tedi" },
				},
			]),
		]);
		const ids = [
			"lost",
			"second",
			"canonical",
			"foreign",
			"orphan",
			"homeless",
			"odd",
			"detached",
		];
		const copy = await save(...ids);
		const before = await readAll();
		const named = { ...copy, factIds: [...ids, "unsaved"] };
		const preview = await recover({ mode: "preview", ...named });
		expect(await readAll()).toEqual(before);
		const { restore } = await recover({ mode: "restore", ...named });
		expect(restore).toEqual({ ...preview.restore, written: true });
		expect(restore).toMatchObject({
			facts: { before: 1, after: 3 },
			links: { before: 0, after: 2 },
			inserted: ["lost", "second"],
			alreadyPresent: ["canonical"],
			refused: [
				{ id: "foreign", reason: "id_in_use", detail: null },
				{ id: "orphan", reason: "tedi_missing", detail: "deleted-tedi" },
				{ id: "homeless", reason: "domain_missing", detail: "deleted-domain" },
				{ id: "odd", reason: "value_not_accepted", detail: "visibility" },
				{ id: "detached", reason: "link_mismatch", detail: "OWNED_BY" },
				{ id: "unsaved", reason: "not_in_saved_copy", detail: null },
			],
			insertedLinks: [{ id: "lost-canonical" }, { id: "second-lost" }],
			refusedLinks: [{ id: "lost-orphan", reason: "fact_missing" }],
		});
		expect(JSON.stringify(restore)).not.toContain(TEXT);

		const after = await readAll();
		const isNew = (row: { id: string }) => restore!.inserted.includes(row.id);
		expect(after.facts.filter((row) => !isNew(row))).toEqual(before.facts);
		expect(after.facts.find((row) => row.id === "lost")).toMatchObject({
			organizationId,
			tediId: "tedi",
			domainId: "domain",
			content: TEXT,
			confidence: 0.73,
			priority: "core",
			visibility: "private",
			accessCount: 4,
			createdAt: "2026-10-02 08:00:00",
			updatedAt: "2026-10-03 09:00:00",
			archivedAt: null,
			// Evidence for its own tedi, and no invented start date.
			usePolicy: "can_use_as_evidence",
			reviewStatus: "pending",
			memoryScope: "tedi",
			status: "active",
			source: "memory-graph-recovery:2026-11-06",
			validFrom: null,
			metadata: null,
		});

		// A second restore finds everything in place.
		const again = await recover({ mode: "restore", ...named });
		expect(again.restore).toMatchObject({
			facts: { before: 3, after: 3 },
			inserted: [],
			alreadyPresent: ["lost", "second", "canonical"],
			insertedLinks: [],
		});
		expect(await readAll()).toEqual(after);

		// The queued update writes the values the graph already holds.
		const queued = await readGraphProjectionBatch(db, organizationId, 0);
		const events = await hydrateDirectDrainBatch({
			db,
			organizationId,
			events: queued.filter((event) =>
				["lost", "lost-canonical"].includes(event.entityId),
			),
			projectionEpoch: "old",
		});
		const written = (id: string) =>
			events.find((event) => event.id === id)?.payload;
		expect(written("lost")).toEqual({
			...graphFact("lost").properties,
			validTo: null,
			archivedAt: null,
		});
		expect(written("lost-canonical")).toEqual({
			...link("lost-canonical", "outgoing", "canonical").properties,
			sourceFactId: "lost",
			targetFactId: "canonical",
			context: null,
		});
	});

	it("restores a decision with its date, owner and links to facts", async () => {
		const linked = (
			type: string,
			labels: string[],
			id: string,
		): GraphRecordCopy["relationships"][number] => ({
			graphId: `graph:${type}:${id}`,
			type,
			direction: "outgoing",
			properties: {},
			other: { labels, id },
		});
		const decision = (
			id: string,
			links: GraphRecordCopy["relationships"] = [],
		): GraphRecordCopy => ({
			id,
			properties: {
				id,
				orgId: organizationId,
				tediId: "tedi",
				action: TEXT,
				rationale: TEXT,
				category: "custom",
				confidence: 0.8,
				outcomeStatus: "success",
				createdAt: "2026-11-06T14:18:57.000Z",
				completedAt: "2026-11-06T14:19:00.000Z",
			},
			relationships: [
				linked("DECIDED_BY", ["Tedi"], "tedi"),
				linked("COMPLETED_AS", ["Outcome"], `${id}:outcome`),
				...links,
			],
		});
		const { db, recover } = await recoveryFixture([
			decision("lost", [
				linked("INFORMED_BY", ["Fact"], "canonical"),
				linked("PRECEDED_BY", ["Decision"], "older"),
			]),
			// The graph update would delete this link and not build it again.
			decision("extra", [linked("USED", ["Skill"], "skill")]),
		]);
		const decisionIds = ["lost", "extra"];
		const saved = (await recover({ mode: "save", decisionIds })).save!.object!;
		const named = {
			decisionIds,
			objectKey: saved.key,
			sha256: saved.sha256,
		};
		const preview = await recover({ mode: "preview", ...named });
		expect(await db.select().from(tediRationaleRecords)).toEqual([]);
		const { restore } = await recover({ mode: "restore", ...named });
		expect(restore).toEqual({ ...preview.restore, written: true });
		expect(restore).toMatchObject({
			decisions: { before: 0, after: 1 },
			inserted: ["lost"],
			refused: [{ id: "extra", reason: "link_mismatch", detail: "USED" }],
		});
		expect(JSON.stringify(restore)).not.toContain(TEXT);
		expect(await db.select().from(tediRationaleRecords)).toMatchObject([
			{
				id: "lost",
				orgId: organizationId,
				tediId: "tedi",
				createdAt: "2026-11-06T14:18:57.000Z",
				evidence: { factIds: ["canonical"] },
				outcome: null,
				runId: null,
			},
		]);
		const again = await recover({ mode: "restore", ...named });
		expect(again.restore).toMatchObject({
			inserted: [],
			alreadyPresent: ["lost"],
		});
		// A copy of decisions is not a copy of facts.
		await expect(
			recover({
				...named,
				mode: "preview",
				decisionIds: undefined,
				factIds: ["lost"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("refuses a wrong hash and another organization's copy", async () => {
		const { clientFor, recover, save, readAll } = await recoveryFixture([
			graphFact("lost"),
		]);
		const copy = await save("lost");
		const before = await readAll();
		const input = { mode: "restore" as const, factIds: ["lost"], ...copy };
		await expect(
			recover({ ...input, sha256: "0".repeat(64) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(clientFor("other")(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await readAll()).toEqual(before);
	});
});
