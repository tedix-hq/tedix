import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { organizations } from "../schema-pg/tables/access";
import {
	graphProjectionOutbox,
	memoryDomains,
	memoryEdges,
	memoryFacts,
} from "../schema-pg/tables/memory";

import {
	corePostgresMigrations,
	createPostgresSessionStore,
	createTestPostgres,
} from "../test/test-postgres";
import {
	getGraphProjectionCanonicalEdgeSample,
	getGraphProjectionCanonicalManagedCounts,
} from "./graph-projection-health";

import { type GraphProjectionOutboxEvent } from "../schema/graph-projection";
import {
	commitGraphProjectionMaintenanceGdsSuccess,
	markGraphProjectionMaintenanceRunning,
	reserveGraphProjectionMaintenanceRun,
} from "./graph-projection-maintenance";
import {
	getProjectionEdge,
	getProjectionFact,
} from "./graph-projection-read-model/entities";
import {
	listGraphProjectionOrganizations,
	measureGraphProjectionBacklog,
} from "./graph-projection/backlog";
import { hydrateCanonicalGraphProjectionRows } from "./graph-projection/hydration";
import {
	acquireGraphProjectionLease,
	advanceGraphProjectionCursor,
	getGraphProjectionHighWater,
	readGraphProjectionBatch,
	recordGraphProjectionFailure,
} from "./graph-projection/lease-cursor";
import { pruneAcknowledgedGraphProjectionEvents } from "./graph-projection/prune";
import { setGraphProjectionReadiness } from "./graph-projection/readiness";

describe("Postgres projection", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	let url: string;
	const at = "2026-11-20T12:00:00.000Z";
	const edgeKey = { organizationId: "org", entityId: "edge" };
	const factEvent = {
		entityKind: "fact",
		entityId: "fact",
		organizationId: "org",
		operation: "upsert",
	} as const;

	async function insertFactEvent(
		eventId: string,
		values: Partial<typeof graphProjectionOutbox.$inferInsert>,
	) {
		const [event] = await db
			.insert(graphProjectionOutbox)
			.values({ ...factEvent, ...values, eventId })
			.returning();
		return event!;
	}

	beforeAll(async () => {
		let installHooks = async () => {};
		{
			const fixture = await createTestPostgres();
			db = fixture.db;
			close = fixture.close;
			url = fixture.url;
			for (const migration of corePostgresMigrations())
				for (const ddl of migration.sql) {
					if (
						ddl.includes(
							"CREATE FUNCTION emit_graph_projection_outbox_marks_unready()",
						)
					)
						installHooks = async () => {
							await fixture.engine.exec(ddl);
						};
					else await fixture.engine.exec(ddl);
				}
		}
		await db.insert(organizations).values([
			{ id: "org", name: "Org", slug: "org" },
			{ id: "other", name: "Other", slug: "other" },
		]);
		await db
			.insert(memoryDomains)
			.values({ id: "domain", organizationId: "org", name: "Domain" });
		await db.insert(memoryFacts).values([
			{
				id: "fact",
				organizationId: "org",
				content: "Fact",
				factType: "technical",
				domainId: "domain",
			},
			{
				id: "target",
				organizationId: "org",
				content: "Target",
				factType: "technical",
			},
			{
				id: "foreign",
				organizationId: "other",
				content: "Other",
				factType: "technical",
			},
		]);
		await db.insert(memoryEdges).values({
			id: "edge",
			sourceFactId: "fact",
			targetFactId: "target",
			relationType: "related_to",
		});
		// Seed before the Postgres hooks to exercise their locked counter backfill.
		await installHooks();
		await db.delete(graphProjectionOutbox);
	}, 120_000);
	afterAll(async () => {
		await close?.();
	});

	it("hydrates mixed events in order while filtering foreign rows and tombstones", async () => {
		const requests: Partial<GraphProjectionOutboxEvent>[] = [
			{},
			{ entityKind: "edge", entityId: "edge" },
			{ organizationId: "other" },
			{ organizationId: "other", entityId: "foreign", operation: "delete" },
			{ entityKind: "domain", entityId: "domain" },
			{},
		];
		const events = requests.map(
			(request, sequence): GraphProjectionOutboxEvent => ({
				...factEvent,
				payload: null,
				schemaVersion: 1,
				attemptCount: 0,
				nextAttemptAt: null,
				lastError: null,
				poisonedAt: null,
				createdAt: at,
				sequence,
				eventId: String(sequence),
				...request,
			}),
		);
		{
			expect(
				await getGraphProjectionCanonicalManagedCounts(db, "org"),
			).toMatchObject({ facts: 2, edges: 1, domains: 1 });
			expect(
				(await getGraphProjectionCanonicalEdgeSample(db, "org")).map(
					(row) => row.id,
				),
			).toEqual(["edge"]);
		}
		const rows = await hydrateCanonicalGraphProjectionRows(db, events);
		expect(rows).toMatchObject([
			{ id: "fact" },
			{ id: "edge", organization_id: "org" },
			null,
			null,
			{ id: "domain" },
			{ id: "fact" },
		]);
		expect(
			await getProjectionFact(db, {
				organizationId: "other",
				entityId: "fact",
			}),
		).toBeNull();
		expect(await getProjectionEdge(db, edgeKey)).toMatchObject({
			sourceFactId: "fact",
			targetFactId: "target",
		});
	});

	it("keeps poisoned heads discoverable and enforces lease and maintenance fences", async () => {
		const event = await insertFactEvent("pending", {
			createdAt: "2026-01-01 00:00:00",
			attemptCount: 7,
		});
		await acquireGraphProjectionLease(db, "org", "owner");
		expect(await acquireGraphProjectionLease(db, "org", "stale")).toBe(false);
		await recordGraphProjectionFailure(db, event, "unavailable");
		expect(await readGraphProjectionBatch(db, "org", 0)).toMatchObject([
			{ eventId: "pending", poisonedAt: expect.any(String) },
		]);
		{
			expect(await listGraphProjectionOrganizations(db)).toEqual(["org"]);
			expect(
				await measureGraphProjectionBacklog(
					db,
					[
						{ organizationId: "org", cursor: 0 },
						{ organizationId: "other", cursor: 0 },
					],
					1,
				),
			).toEqual({ organizations: 2, pending: 1, capped: 1 });
		}
		expect(
			await advanceGraphProjectionCursor(db, "org", "stale", event.sequence),
		).toBe(false);
		expect(
			await advanceGraphProjectionCursor(db, "org", "owner", event.sequence),
		).toBe(true);
		{
			await reserveGraphProjectionMaintenanceRun(db, {
				id: "run",
				runtimeEnvironment: "production",
				organizationId: "org",
				operation: "gds_refresh",
				idempotencyKey: "key",
				requestFingerprint: "fingerprint",
			});
			await markGraphProjectionMaintenanceRunning(
				db,
				"production",
				"org",
				"run",
			);
			await setGraphProjectionReadiness(db, {
				organizationId: "org",
				state: "ready",
				projectionEpoch: "epoch",
				persistedWatermark: event.sequence,
			});
			const success = {
				runtimeEnvironment: "production" as const,
				organizationId: "org",
				id: "run",
				watermark: event.sequence,
				epoch: "epoch",
				result: { nodes: 1 },
				leaseToken: "owner",
			};
			expect(
				await commitGraphProjectionMaintenanceGdsSuccess(db, {
					...success,
					epoch: "stale",
				}),
			).toBe(false);
			expect(
				await commitGraphProjectionMaintenanceGdsSuccess(db, success),
			).toBe(true);
			await pruneAcknowledgedGraphProjectionEvents(db, { now: new Date(at) });
			expect(await readGraphProjectionBatch(db, "org", 0)).toEqual([]);
		}
	});

	it("rolls back both failure writes when the consumer write is rejected", async () => {
		const event = await insertFactEvent("rollback", {
			organizationId: "other",
			entityId: "foreign",
		});
		await acquireGraphProjectionLease(db, "other", "owner");
		{
			await db.run(
				sql`CREATE FUNCTION reject_projection_failure() RETURNS trigger LANGUAGE plpgsql AS $function$ BEGIN RAISE EXCEPTION 'rejected'; END; $function$`,
			);
			await db.run(
				sql`CREATE TRIGGER reject_projection_failure BEFORE UPDATE OF last_error ON graph_projection_consumers FOR EACH ROW WHEN (NEW.last_error = 'reject') EXECUTE FUNCTION reject_projection_failure()`,
			);
		}
		await expect(
			recordGraphProjectionFailure(db, event, "reject"),
		).rejects.toThrow("rejected");
		expect(
			(await readGraphProjectionBatch(db, "other", event.sequence - 1))[0]
				?.attemptCount,
		).toBe(0);
	});

	it("emits old relation tombstones, rejects tenant moves and rolls back canonical writes with their events", async () => {
		const facts = memoryFacts;
		const edges = memoryEdges;
		const cursor = await getGraphProjectionHighWater(db, "org");
		const readEvents = () => readGraphProjectionBatch(db, "org", cursor);
		await db
			.update(edges)
			.set({ relationType: "requires" })
			.where(eq(edges.id, "edge"));
		const changed = await readEvents();
		expect(changed).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					entityKind: "edge",
					operation: "delete",
					payload: expect.objectContaining({ relationType: "related_to" }),
				}),
				expect.objectContaining({
					entityKind: "edge",
					entityId: "edge",
					operation: "upsert",
				}),
			]),
		);
		await expect(
			db
				.update(facts)
				.set({ organizationId: "other" })
				.where(eq(facts.id, "fact")),
		).rejects.toThrow();
		await expect(
			db
				.update(edges)
				.set({ targetFactId: "foreign" })
				.where(eq(edges.id, "edge")),
		).rejects.toThrow();
		await expect(
			db.batch([
				db
					.update(facts)
					.set({ content: "must roll back" })
					.where(eq(facts.id, "fact")),
				db
					.update(facts)
					.set({ content: sql`NULL` })
					.where(eq(facts.id, "target")),
			]),
		).rejects.toThrow();
		const fact = await getProjectionFact(db, {
			organizationId: "org",
			entityId: "fact",
		});
		expect(fact?.content).toBe("Fact");
		expect(await readEvents()).toEqual(changed);
		await db.delete(facts).where(eq(facts.id, "target"));
		const deleted = await readGraphProjectionBatch(
			db,
			"org",
			changed.at(-1)!.sequence,
		);
		expect(deleted).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					entityKind: "fact",
					entityId: "target",
					operation: "delete",
				}),
				expect.objectContaining({
					entityKind: "edge",
					operation: "delete",
					payload: expect.objectContaining({ targetFactId: "target" }),
				}),
			]),
		);
		expect(await getProjectionEdge(db, edgeKey)).toBeNull();
	});

	it("does not read past an earlier event whose transaction is still open", async () => {
		const cursor = await getGraphProjectionHighWater(db, "org");
		const insertFact = (id: string) =>
			`INSERT INTO memory_facts (id, organization_id, content, fact_type) VALUES ('${id}', 'org', '${id}', 'technical')`;
		const bulk = await createPostgresSessionStore(url);
		const late = await createPostgresSessionStore(url);
		try {
			await bulk.engine.exec("BEGIN");
			await bulk.engine.exec(insertFact("bulk-1"));
			// Takes the next sequence, then waits for the bulk write's row lock.
			await late.engine.exec("BEGIN");
			const lateInsert = late.engine.exec(insertFact("late"));
			await expect
				.poll(async () => {
					const { rows } = await bulk.engine.query(
						"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
					);
					return rows.length;
				})
				.toBeGreaterThan(0);
			await bulk.engine.exec(insertFact("bulk-2"));
			await bulk.engine.exec("COMMIT");
			await lateInsert;

			let finished = false;
			const read = readGraphProjectionBatch(db, "org", cursor).finally(() => {
				finished = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(finished).toBe(false);
			await late.engine.exec("COMMIT");
			expect((await read).map((event) => event.entityId)).toEqual([
				"bulk-1",
				"late",
				"bulk-2",
			]);
		} finally {
			await bulk.close();
			await late.close();
		}
	});
});
