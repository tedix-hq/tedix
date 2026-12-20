import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { describe, expect, it, vi, onTestFinished } from "vite-plus/test";
import type { GraphProjectionOutboxEvent } from "../schema/graph-projection";
import {
	getGraphProjectionBacklogStats,
	listGraphProjectionConsumerHealth,
	listGraphProjectionOrganizations,
	measureGraphProjectionBacklog,
} from "./graph-projection/backlog";
import {
	readGraphEdgeBackfillPage,
	readGraphFactBackfillPage,
} from "./graph-projection/hydration";
import {
	acquireGraphProjectionLease,
	advanceGraphProjectionCursor,
	coalesceGraphProjectionEvents,
	getGraphProjectionCursor,
	readGraphProjectionBatch,
	recordGraphProjectionFailure,
	releaseGraphProjectionLease,
	renewGraphProjectionLease,
} from "./graph-projection/lease-cursor";
import { pruneAcknowledgedGraphProjectionEvents } from "./graph-projection/prune";
import {
	getGraphProjectionReadState,
	listGraphProjectionCertificationOrganizations,
	setGraphProjectionReadiness,
} from "./graph-projection/readiness";

async function projectionDb() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	return { db, engine };
}

async function insertOutbox(
	engine: PostgresTestEngine,
	input: {
		id: string;
		orgId?: string;
		createdAt?: string;
		attemptCount?: number;
		nextAttemptAt?: string | null;
		poisonedAt?: string | null;
	},
): Promise<number> {
	const {
		rows: [row],
	} = await engine.query<{ sequence: string }>(
		`
		INSERT INTO graph_projection_outbox (
			event_id, organization_id, entity_kind, entity_id, operation,
			attempt_count, next_attempt_at, poisoned_at, created_at
		) VALUES ($1, $2, 'fact', $1, 'upsert', $3, $4, $5, $6)
		RETURNING sequence
	`,
		[
			input.id,
			input.orgId ?? "org-1",
			input.attemptCount ?? 0,
			input.nextAttemptAt ?? null,
			input.poisonedAt ?? null,
			input.createdAt ?? "2026-07-01T00:00:00.000Z",
		],
	);
	return Number(row?.sequence);
}

async function insertConsumer(
	engine: PostgresTestEngine,
	organizationId: string,
	cursor: number,
	extra: { updatedAt?: string; lastError?: string | null } = {},
): Promise<void> {
	await engine.query(
		`
		INSERT INTO graph_projection_consumers
			(organization_id, last_projected_sequence, last_error, updated_at)
		VALUES ($1, $2, $3, $4)
	`,
		[
			organizationId,
			cursor,
			extra.lastError ?? null,
			extra.updatedAt ?? "2026-07-01T00:00:00.000Z",
		],
	);
}

async function insertOrganizations(
	engine: PostgresTestEngine,
	...ids: string[]
): Promise<void> {
	await engine.query(
		"INSERT INTO organizations (id, name, slug) SELECT id, id, id FROM unnest($1::text[]) id",
		[ids],
	);
}

async function outboxSequences(engine: PostgresTestEngine): Promise<number[]> {
	const { rows } = await engine.query(
		"SELECT sequence FROM graph_projection_outbox ORDER BY sequence",
	);
	return rows.map((row) => Number(row.sequence));
}

async function seedPrunable(
	engine: PostgresTestEngine,
	count: number,
): Promise<number> {
	let last = 0;
	for (let i = 0; i < count; i += 1) {
		last = await insertOutbox(engine, {
			id: `prunable-${i}`,
			createdAt: "2026-07-01 00:00:00",
		});
	}
	return last;
}

function event(
	sequence: number,
	kind: GraphProjectionOutboxEvent["entityKind"],
	entityId: string,
	operation: GraphProjectionOutboxEvent["operation"] = "upsert",
): GraphProjectionOutboxEvent {
	return {
		sequence,
		eventId: `event-${sequence}`,
		organizationId: "org-1",
		entityKind: kind,
		entityId,
		operation,
		payload: null,
		schemaVersion: 1,
		attemptCount: 0,
		nextAttemptAt: null,
		lastError: null,
		poisonedAt: null,
		createdAt: "2026-07-01T00:00:00.000Z",
	};
}

const pruneAt = (now: string, limit: number, maxBatches?: number) => ({
	now: new Date(now),
	retentionDays: 7,
	limit,
	maxBatches,
});

describe("graph projection ledger queries", () => {
	it("keeps retry and poison heads visible in strict sequence order", async () => {
		const { engine, db } = await projectionDb();
		const first = await insertOutbox(engine, {
			id: "retry",
			nextAttemptAt: "2099-01-01T00:00:00.000Z",
		});
		const second = await insertOutbox(engine, {
			id: "poison",
			poisonedAt: "2026-07-01T00:00:00.000Z",
		});
		const rows = await readGraphProjectionBatch(db, "org-1", 0, 10);

		expect(rows.map((row) => row.sequence)).toEqual([first, second]);
		expect(rows[0]!.nextAttemptAt).not.toBeNull();
		expect(rows[1]!.poisonedAt).not.toBeNull();
	});

	it("rotates pending organizations fairly and does not hide poison heads", async () => {
		const { engine, db } = await projectionDb();
		await insertOutbox(engine, {
			id: "org-a-poison",
			orgId: "org-a",
			poisonedAt: "2026-07-01T00:00:00.000Z",
		});
		await insertOutbox(engine, { id: "org-b-pending", orgId: "org-b" });
		await insertConsumer(engine, "org-a", 0, {
			updatedAt: "2026-07-02T00:00:00.000Z",
		});
		await insertConsumer(engine, "org-b", 0);

		await expect(listGraphProjectionOrganizations(db, 10)).resolves.toEqual([
			"org-b",
			"org-a",
		]);
	});

	it("discovers a never-leased organization ahead of serviced ones", async () => {
		const { engine, db } = await projectionDb();
		// `acquireGraphProjectionLease` writes the consumer row, and it only runs
		// after discovery -- so a tenant's very first event has no consumer row to
		// join against. Discovery has to reach it through `organizations`.
		await insertOutbox(engine, { id: "fresh-first-event", orgId: "org-fresh" });
		await insertOutbox(engine, { id: "served-pending", orgId: "org-served" });
		await insertOrganizations(engine, "org-fresh", "org-served");
		await insertConsumer(engine, "org-served", 0);

		await expect(listGraphProjectionOrganizations(db, 10)).resolves.toEqual([
			"org-fresh",
			"org-served",
		]);
	});

	it("omits organizations whose backlog is fully acknowledged", async () => {
		const { engine, db } = await projectionDb();
		const acked = await insertOutbox(engine, {
			id: "acked",
			orgId: "org-quiet",
		});
		await insertOutbox(engine, { id: "pending", orgId: "org-busy" });
		await insertOrganizations(engine, "org-quiet", "org-busy");
		await insertConsumer(engine, "org-quiet", acked);
		await insertConsumer(engine, "org-busy", 0, {
			updatedAt: "2026-07-02T00:00:00.000Z",
		});

		await expect(listGraphProjectionOrganizations(db, 10)).resolves.toEqual([
			"org-busy",
		]);
	});

	it("skips an organization whose last drain failed inside the cooldown", async () => {
		const { engine, db } = await projectionDb();
		await insertOutbox(engine, { id: "failing", orgId: "org-failing" });
		await insertOutbox(engine, { id: "old-failure", orgId: "org-cooled" });
		await insertOutbox(engine, { id: "healthy", orgId: "org-healthy" });
		const lastError = "graph unreachable";
		await insertConsumer(engine, "org-failing", 0, {
			lastError,
			updatedAt: "2026-10-21T22:05:00.000Z",
		});
		await insertConsumer(engine, "org-cooled", 0, {
			lastError,
			updatedAt: "2026-10-21T21:00:00.000Z",
		});
		await insertConsumer(engine, "org-healthy", 0, {
			updatedAt: "2026-10-21T22:06:00.000Z",
		});

		await expect(
			listGraphProjectionOrganizations(db, 10, {
				failedSince: "2026-10-21T22:00:00.000Z",
			}),
		).resolves.toEqual(["org-cooled", "org-healthy"]);
	});

	it("measures pending backlog per organization up to a cap", async () => {
		const { engine, db } = await projectionDb();
		const first = await insertOutbox(engine, { id: "a-1", orgId: "org-a" });
		await insertOutbox(engine, { id: "a-2", orgId: "org-a" });
		await insertOutbox(engine, { id: "a-3", orgId: "org-a" });
		for (let index = 0; index < 4; index += 1) {
			await insertOutbox(engine, { id: `b-${index}`, orgId: "org-b" });
		}

		await expect(
			measureGraphProjectionBacklog(
				db,
				[
					{ organizationId: "org-a", cursor: first },
					{ organizationId: "org-b", cursor: 0 },
				],
				3,
			),
		).resolves.toEqual({ organizations: 2, pending: 5, capped: 1 });
	});

	it("recertifies stale ready rows and retries quiet baseline-complete failures", async () => {
		const { engine, db } = await projectionDb();
		await engine.exec(`
			INSERT INTO graph_projection_readiness
				(organization_id, state, repair_phase, repair_high_water, last_certified_at, updated_at)
			VALUES
				('ready-stale', 'ready', 'complete', 10, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
				('degraded-old', 'degraded', 'complete', 10, NULL, '2026-07-01T00:00:00.000Z'),
				('catching-recent', 'catching_up', 'complete', 10, NULL, '2026-07-03T00:00:00.000Z'),
				('repair-incomplete', 'degraded', 'facts', 10, NULL, '2026-07-01T00:00:00.000Z')
		`);
		const cutoff = "2026-07-02T00:00:00.000Z";

		await expect(
			listGraphProjectionCertificationOrganizations(db, cutoff, cutoff, 10),
		).resolves.toEqual(["degraded-old", "ready-stale"]);
	});

	it("uses one Workflow-compatible lease API and never steals a live token", async () => {
		const { engine, db } = await projectionDb();
		const acquire = (token: string) =>
			acquireGraphProjectionLease(db, "org-1", token, 60_000);
		const renew = (token: string) =>
			renewGraphProjectionLease(db, "org-1", token, 60_000);

		await expect(acquire("workflow-a")).resolves.toBe(true);
		await expect(acquire("workflow-b")).resolves.toBe(false);
		await expect(acquire("workflow-a")).resolves.toBe(true);
		await expect(renew("workflow-b")).resolves.toBe(false);
		await expect(renew("workflow-a")).resolves.toBe(true);

		await releaseGraphProjectionLease(db, "org-1", "workflow-b");
		expect(
			(await engine.query("SELECT lease_token FROM graph_projection_consumers"))
				.rows[0]!.lease_token,
		).toBe("workflow-a");
		await releaseGraphProjectionLease(db, "org-1", "workflow-a");
		await expect(acquire("workflow-b")).resolves.toBe(true);
	});

	it("atomically fences cursor advancement by lease, expiry, and expected cursor", async () => {
		const { engine, db } = await projectionDb();
		const advance = (token: string, to: number, expectedCursor: number) =>
			advanceGraphProjectionCursor(db, "org-1", token, to, { expectedCursor });

		await expect(
			acquireGraphProjectionLease(db, "org-1", "workflow-a", 60_000),
		).resolves.toBe(true);
		await expect(advance("workflow-b", 10, 0)).resolves.toBe(false);
		await expect(advance("workflow-a", 10, 0)).resolves.toBe(true);
		await expect(advance("workflow-a", 5, 10)).resolves.toBe(false);
		await expect(advance("workflow-a", 11, 0)).resolves.toBe(false);
		// A durable step that committed this exact advance and was then replayed
		// must see its own outcome, not a fence. Only the lease holder can have
		// produced this state, so re-reporting it is not a weakened CAS.
		await expect(advance("workflow-a", 10, 0)).resolves.toBe(true);
		// A different lease holder replaying the same sequence is still fenced.
		await expect(advance("workflow-b", 10, 0)).resolves.toBe(false);
		await expect(getGraphProjectionCursor(db, "org-1")).resolves.toBe(10);

		await engine.exec(
			"UPDATE graph_projection_consumers SET lease_until = '2000-01-01T00:00:00.000Z'",
		);
		await expect(advance("workflow-a", 11, 10)).resolves.toBe(false);
		await expect(getGraphProjectionCursor(db, "org-1")).resolves.toBe(10);
	});

	it("preserves the stable projection generation across repair checkpoints", async () => {
		const { db } = await projectionDb();
		const generation = "projection-generation-a";
		await setGraphProjectionReadiness(db, {
			organizationId: "org-1",
			state: "ready",
			projectionEpoch: generation,
			persistedWatermark: 12,
			gdsWatermark: 12,
			gdsEpoch: generation,
			certified: true,
		});
		const repair = {
			repairId: "repair-1",
			repairPhase: "facts",
			repairCursor: "fact-100",
			repairHighWater: 12,
		} as const;
		await setGraphProjectionReadiness(db, {
			organizationId: "org-1",
			state: "catching_up",
			reason: "repair_in_progress",
			...repair,
			repairStartedAt: "2026-07-27T00:00:00.000Z",
		});

		await expect(
			getGraphProjectionReadState(db, "org-1"),
		).resolves.toMatchObject({
			state: "catching_up",
			projectionEpoch: generation,
			persistedWatermark: 12,
			gdsWatermark: 12,
			gdsEpoch: generation,
			...repair,
		});
	});

	it("tracks retry and poison backlog independently", async () => {
		const { engine, db } = await projectionDb();
		await insertOutbox(engine, { id: "pending" });
		await insertOutbox(engine, {
			id: "retry",
			attemptCount: 1,
			nextAttemptAt: "2099-01-01T00:00:00.000Z",
		});
		await insertOutbox(engine, {
			id: "poison",
			attemptCount: 8,
			poisonedAt: "2026-07-01T00:00:00.000Z",
		});
		await insertConsumer(engine, "org-1", 1);

		await expect(getGraphProjectionBacklogStats(db, "org-1")).resolves.toEqual({
			cursor: 1,
			highWaterSequence: 3,
			pendingCount: 2,
			retryCount: 1,
			poisonedCount: 1,
			oldestPendingAt: "2026-07-01T00:00:00.000Z",
		});
	});

	it("records failures on both the event and consumer diagnostic", async () => {
		const { engine, db } = await projectionDb();
		await insertOutbox(engine, { id: "failed" });
		await insertConsumer(engine, "org-1", 0);
		const [failed] = await readGraphProjectionBatch(db, "org-1", 0, 1);

		await recordGraphProjectionFailure(
			db,
			failed!,
			new Error("neo4j unavailable"),
		);

		expect(
			(
				await engine.query(
					"SELECT attempt_count::int, last_error FROM graph_projection_outbox",
				)
			).rows[0],
		).toMatchObject({ attempt_count: 1, last_error: "neo4j unavailable" });
		expect(
			(await engine.query("SELECT last_error FROM graph_projection_consumers"))
				.rows[0]?.last_error,
		).toBe("neo4j unavailable");
	});

	it("prunes only old acknowledged rows and honors the batch bound", async () => {
		const { engine, db } = await projectionDb();
		await insertOutbox(engine, { id: "old-acked-a" });
		const oldAckedB = await insertOutbox(engine, { id: "old-acked-b" });
		const oldPending = await insertOutbox(engine, { id: "old-pending" });
		const recentAcked = await insertOutbox(engine, {
			id: "recent-acked",
			createdAt: "2026-07-26T12:00:00.000Z",
		});
		await insertConsumer(engine, "org-1", oldAckedB);

		await expect(
			pruneAcknowledgedGraphProjectionEvents(
				db,
				pruneAt("2026-07-27T12:00:00.000Z", 1),
			),
		).resolves.toBe(1);
		expect(await outboxSequences(engine)).toEqual([
			oldAckedB,
			oldPending,
			recentAcked,
		]);
	});

	// `created_at` has no TypeScript writer: SQL triggers leave it on the
	// `CURRENT_TIMESTAMP` default, so every stored row is space-separated
	// ('2026-07-20 18:00:00'). An ISO cutoff mis-sorts against exactly those
	// rows -- 'T' (0x54) > ' ' (0x20) -- so every row on the cutoff DAY compares
	// below the cutoff and is pruned up to a day early. Both rows here sit on the
	// boundary day, one inside the window and one outside it, which is the only
	// place the two formats disagree.
	it("honors the retention boundary against space-format created_at", async () => {
		const { engine, db } = await projectionDb();
		await insertOutbox(engine, {
			id: "boundary-outside",
			createdAt: "2026-07-20 06:00:00",
		});
		const insideRetention = await insertOutbox(engine, {
			id: "boundary-inside",
			createdAt: "2026-07-20 18:00:00",
		});
		await insertConsumer(engine, "org-1", insideRetention);

		await expect(
			pruneAcknowledgedGraphProjectionEvents(
				db,
				pruneAt("2026-07-27T12:00:00.000Z", 100),
			),
		).resolves.toBe(1);
		expect(await outboxSequences(engine)).toEqual([insideRetention]);
	});

	// The count MUST come from D1's `changes`, not from a `RETURNING` row count.
	// `RETURNING` reports MATCHED rows, so the first wiring of this prune
	// reported 10 x its 5,000 batch cap on five consecutive nightly production
	// runs while the outbox never lost a single row. Pinning "reported == rows
	// that actually disappeared" across several batches is the assertion that
	// tells those two apart.
	it("reports exactly the rows it removed across batches", async () => {
		const { engine, db } = await projectionDb();
		await seedPrunable(engine, 7);
		const retained = await insertOutbox(engine, {
			id: "retained",
			createdAt: "2026-07-26 12:00:00",
		});
		await insertConsumer(engine, "org-1", retained);

		const pauses = vi.spyOn(globalThis, "setTimeout");
		try {
			const prune = pruneAcknowledgedGraphProjectionEvents(
				db,
				pruneAt("2026-08-01T00:00:00.000Z", 2, 10),
			);
			await expect(prune).resolves.toBe(7);
			expect(
				pauses.mock.calls
					.filter((call) => call[1] === 1000)
					.map((call) => call[1]),
			).toEqual([1000, 1000, 1000]);
		} finally {
			pauses.mockRestore();
		}
		expect(await outboxSequences(engine)).toEqual([retained]);
	});

	it("caps the work it does per call at maxBatches", async () => {
		const { engine, db } = await projectionDb();
		await insertConsumer(engine, "org-1", await seedPrunable(engine, 7));

		await expect(
			pruneAcknowledgedGraphProjectionEvents(
				db,
				pruneAt("2026-08-01T00:00:00.000Z", 2, 2),
			),
		).resolves.toBe(4);
	});

	// Fail closed on the production symptom itself: a DELETE that reports
	// deletions which do not land. Five nightly runs returned a confident
	// 50,000 against an untouched table; the prune must refuse to report a
	// number its own keyset contradicts.
	it("throws when reported deletions do not move the prunable head", async () => {
		const { db, engine } = await projectionDb();
		await insertConsumer(engine, "org-1", await seedPrunable(engine, 4));
		// The driver reports a deleted row, but a trigger restores its original key.
		await engine.exec(`
			CREATE FUNCTION restore_pruned_event() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				INSERT INTO graph_projection_outbox SELECT OLD.*;
				RETURN NULL;
			END;
			$$;
			CREATE TRIGGER restore_pruned_event AFTER DELETE ON graph_projection_outbox
				FOR EACH ROW EXECUTE FUNCTION restore_pruned_event();
		`);
		await expect(
			pruneAcknowledgedGraphProjectionEvents(
				db,
				pruneAt("2026-08-01T00:00:00.000Z", 2),
			),
		).rejects.toThrow(/prunable head did not advance/);
		expect(await outboxSequences(engine)).toHaveLength(4);
	});
});

describe("coalesceGraphProjectionEvents", () => {
	it("keeps the newest node mutation, orders nodes before relationships and preserves relation history", () => {
		const rows = coalesceGraphProjectionEvents([
			event(1, "fact", "fact-1"),
			event(2, "edge", "edge-1", "delete"),
			event(3, "fact", "fact-1"),
			event(4, "edge", "edge-1", "upsert"),
			event(5, "entity_resolution", "resolution-1", "delete"),
			event(6, "entity_resolution", "resolution-1", "upsert"),
		]);

		expect(
			rows.map((row) => [row.sequence, row.entityKind, row.operation]),
		).toEqual([
			[3, "fact", "upsert"],
			[2, "edge", "delete"],
			[4, "edge", "upsert"],
			[5, "entity_resolution", "delete"],
			[6, "entity_resolution", "upsert"],
		]);
	});
});

describe("graph projection repair scans", () => {
	it("uses a stable id keyset and includes archived graph-anchor facts", async () => {
		const { engine, db } = await projectionDb();
		await insertOrganizations(engine, "org-1", "org-2");
		await engine.exec(`
			INSERT INTO memory_facts
				(id, organization_id, content, fact_type, memory_scope, archived_at)
			VALUES ('a', 'org-1', 'active', 'technical', 'tedi', NULL),
				('b', 'org-1', 'anchor', 'technical', 'graph', NULL),
				('c', 'org-1', 'archived', 'technical', 'tedi', '2026-07-01'),
				('d', 'org-2', 'other tenant', 'technical', 'graph', NULL)
		`);

		const first = await readGraphFactBackfillPage(db, "org-1", { limit: 2 });
		const second = await readGraphFactBackfillPage(db, "org-1", {
			afterId: first.nextCursor!,
			limit: 2,
		});

		expect(first.rows.map((row) => row.id)).toEqual(["a", "b"]);
		expect(first.done).toBe(false);
		expect(second.rows.map((row) => row.id)).toEqual(["c"]);
		expect(second.done).toBe(true);
	});

	it("excludes cross-tenant edges from repair pages", async () => {
		const { engine, db } = await projectionDb();
		await insertOrganizations(engine, "org-1", "org-2");
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, content, fact_type) VALUES
				('a', 'org-1', 'a', 'technical'),
				('b', 'org-1', 'b', 'technical'),
				('foreign', 'org-2', 'foreign', 'technical');
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type) VALUES
				('local', 'a', 'b', 'related_to');
			ALTER TABLE memory_edges DISABLE TRIGGER memory_edges_same_org_insert;
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
			VALUES ('cross', 'a', 'foreign', 'related_to');
			ALTER TABLE memory_edges ENABLE TRIGGER memory_edges_same_org_insert;
		`);

		const page = await readGraphEdgeBackfillPage(db, "org-1", { limit: 10 });

		expect(page.rows.map((row) => row.id)).toEqual(["local"]);
		expect(page.rows[0]?.organizationId).toBe("org-1");
	});
});

describe("listGraphProjectionConsumerHealth", () => {
	it("reads success evidence independently of activity and scopes pending work to its consumer", async () => {
		const { engine, db } = await projectionDb();
		await engine.exec(`
			INSERT INTO graph_projection_consumers (organization_id, last_projected_sequence, last_success_at, updated_at) VALUES
				('stuck', 10, '2026-07-20T08:00:00.000Z', '2026-07-27T08:00:00.000Z'),
				('idle', 100, NULL, '2026-07-27T08:00:00.000Z');
			INSERT INTO graph_projection_outbox (sequence, event_id, organization_id, entity_kind, entity_id, operation, created_at) VALUES
				(1, 'acked', 'stuck', 'fact', 'f1', 'upsert', '2026-07-01T00:00:00.000Z'),
				(11, 'pending', 'stuck', 'fact', 'f2', 'upsert', '2026-07-26T08:00:00.000Z'),
				(101, 'other', 'other-org', 'fact', 'f3', 'upsert', '2026-07-01T00:00:00.000Z');
		`);
		expect(await listGraphProjectionConsumerHealth(db)).toEqual([
			{ organizationId: "idle", lastSuccessAt: null, oldestPendingAt: null },
			{
				organizationId: "stuck",
				lastSuccessAt: "2026-07-20T08:00:00.000Z",
				oldestPendingAt: "2026-07-26T08:00:00.000Z",
			},
		]);
	});
});
