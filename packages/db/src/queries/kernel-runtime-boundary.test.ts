import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns as sqliteRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelRuntimeRuns } from "../schema-pg/tables/kernel";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	countTediRuntimeEvents,
	hasTediRuntimeEvent,
	listTediRuntimeEvents,
} from "./kernel-runtime-events/tedi-reads";
import {
	insertKernelRuntimeEventIfAbsent,
	KernelRuntimeEventConflictError,
} from "./kernel-runtime-events/writes";
import { listKernelRuntimeEvents } from "./kernel-runtime-events/reads";
import {
	hasPartitionTediEvent,
	listPartitionKernelRuntimeEvents,
	listPartitionTediEvents,
} from "./kernel-runtime-events/partition-reads";
import { insertTediRuntimeEvent } from "./tedi-runtime-event-writes";
import { listPartitionTediRuntimeEvents } from "./tedi-runtime-event-partitions";
import {
	findKernelRuntimeRunByChild,
	getKernelRuntimeRun,
	listKernelRuntimeRunMetadata,
	listKernelRuntimeRuns,
} from "./kernel-run-reads";
import { findKernelRuntimeRunForOutputRevision } from "./kernel-run-lookups";
import { updateKernelRuntimeRunForOrg } from "./kernel-run-updates";

function fixture(): { db: DbClient; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			organizations,
			runtimeProfiles,
			policyPacks,
			workspaceTemplateSets,
			tedis,
			sqliteRuntimeRuns,
			kernelRuntimeEvents,
			tediRuntimeEvents,
		),
	);
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'One', 'one'),
			('org-2', 'Two', 'two');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1', 'org-1', 'Tedi One', 'tedi-one');
	`);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

async function coreFixture(
	onQuery?: Parameters<typeof createMigratedPostgres>[0],
) {
	const { db, engine, close } = await createMigratedPostgres(onQuery);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES
			('org-1','One','one'), ('org-2','Two','two');
		INSERT INTO tedis (id,organization_id,name,slug)
			VALUES ('tedi-1','org-1','Tedi One','tedi-one');
	`);
	return { db, engine };
}

async function seedRuns(
	engine: Awaited<ReturnType<typeof coreFixture>>["engine"],
) {
	await engine.exec(`
		INSERT INTO kernel_runtime_runs (
			id, organization_id, conversation_id, status, delegated_tedi_id,
			child_run_id, metadata, created_at, updated_at
		) VALUES
			('run-old', 'org-1', 'conversation-1', 'running', 'tedi-1',
			 'child-1', '{"rank":1}', '2026-07-31T10:00:00Z', '2026-07-31T10:00:00Z'),
			('run-new', 'org-1', 'conversation-1', 'queued', NULL,
			 NULL, '{"rank":2}', '2026-07-31T11:00:00Z', '2026-07-31T11:00:00Z'),
			('run-other-org', 'org-2', 'conversation-1', 'failed', NULL,
			 NULL, '{"rank":3}', '2026-07-31T12:00:00Z', '2026-07-31T12:00:00Z');
	`);
}

describe("kernel runtime query boundary", () => {
	it("rejects cross-tenant causes and keeps the original cause on replay", async () => {
		const { db } = await coreFixture();
		const scope = {
			organizationId: "org-1",
			conversationId: "conversation-1",
		};
		const cause = { ...scope, kind: "message.received" } as const;
		const child = { ...scope, id: "child", kind: "run.started" } as const;
		for (const id of ["cause", "other-cause"]) {
			await insertKernelRuntimeEventIfAbsent(db, { ...cause, id });
		}
		const boundChild = { ...child, causeEventId: "cause" };
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				...boundChild,
				id: "foreign-child",
				organizationId: "org-2",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
		await insertKernelRuntimeEventIfAbsent(db, boundChild);
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				...child,
				causeEventId: "other-cause",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
		await expect(
			insertKernelRuntimeEventIfAbsent(db, child),
		).resolves.toMatchObject({
			inserted: false,
			row: { causeEventId: "cause" },
		});

		const legacy = {
			...child,
			id: "legacy",
		};
		await insertKernelRuntimeEventIfAbsent(db, legacy);
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				...legacy,
				causeEventId: "cause",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
		await expect(
			insertKernelRuntimeEventIfAbsent(db, legacy),
		).resolves.toMatchObject({
			row: { causeEventId: null },
		});
	});

	it("projects metadata trace ids into indexed runtime columns", async () => {
		const { db } = await coreFixture();
		const tediInsert = await insertTediRuntimeEvent(db, {
			id: "tedi-trace",
			organizationId: "org-1",
			tediId: "tedi-1",
			kind: "run.started",
			runtimeBackend: "cloudflare-agents",
			runtimeMetadata: { traceId: "trace-tedi" },
		});
		const kernelInsert = await insertKernelRuntimeEventIfAbsent(db, {
			id: "kernel-trace",
			organizationId: "org-1",
			kind: "run.started",
			conversationId: "conversation-1",
			runtimeMetadata: { traceId: "trace-kernel" },
		});

		expect(kernelInsert.row?.traceId).toBe("trace-kernel");
		expect(tediInsert?.traceId).toBe("trace-tedi");
	});

	it("keeps run reads tenant-scoped, ordered, and patchable on Postgres", async () => {
		const { db, engine } = await coreFixture();
		await seedRuns(engine);

		await expect(
			getKernelRuntimeRun(db, { id: "run-old", organizationId: "org-2" }),
		).resolves.toBeUndefined();
		await expect(
			listKernelRuntimeRuns(db, {
				organizationId: "org-1",
				conversationId: "conversation-1",
				limit: 10,
			}),
		).resolves.toMatchObject([{ id: "run-new" }, { id: "run-old" }]);
		await expect(
			listKernelRuntimeRunMetadata(db, {
				organizationId: "org-1",
				conversationId: "conversation-1",
				limit: 1,
			}),
		).resolves.toEqual([{ metadata: { rank: 2 } }]);
		await expect(
			findKernelRuntimeRunByChild(db, {
				organizationId: "org-1",
				delegatedTediId: "tedi-1",
				childRunId: "child-1",
			}),
		).resolves.toMatchObject({ id: "run-old" });

		await updateKernelRuntimeRunForOrg(db, {
			id: "run-old",
			organizationId: "org-1",
			patch: { status: "completed", preview: "done" },
		});
		await updateKernelRuntimeRunForOrg(db, {
			id: "run-old",
			organizationId: "org-2",
			patch: { preview: "wrong tenant" },
		});
		await expect(
			getKernelRuntimeRun(db, { id: "run-old", organizationId: "org-1" }),
		).resolves.toMatchObject({
			status: "completed",
			preview: "done",
		});
	});

	it("pages run-less conversation events in index order without scanning run history", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO kernel_runtime_events (id, organization_id, kind, conversation_id, run_id, created_at) VALUES
				('a', 'org-1', 'conversation.updated', 'conversation-1', NULL, '2026-07-31T10:00:00Z'),
				('b', 'org-1', 'conversation.updated', 'conversation-1', NULL, '2026-07-31T10:00:00Z'),
				('run-event', 'org-1', 'run.started', 'conversation-1', 'run-1', '2026-07-31T09:00:00Z'),
				('foreign-tenant', 'org-2', 'conversation.updated', 'conversation-1', NULL, '2026-07-31T09:00:00Z'),
				('other-conversation', 'org-1', 'conversation.updated', 'conversation-2', NULL, '2026-07-31T09:00:00Z');
		`);
		const statements = captureStatements(sqlite);
		await expect(
			listPartitionKernelRuntimeEvents(db, {
				organizationId: "org-1",
				conversationId: "conversation-1",
				runIdNull: true,
				order: "asc",
				limit: 2,
			}),
		).resolves.toMatchObject([{ id: "a" }, { id: "b" }]);
		const plan = queryPlan(sqlite, statements.at(-1)!);
		expect(plan).toContain(
			"USING INDEX idx_kernel_runtime_events_conversation_run_created (organization_id=? AND conversation_id=? AND run_id=?)",
		);
		expect(plan).not.toContain("TEMP B-TREE");
		sqlite.close();
	});

	it("preserves parent and child event cursor ordering and receipt counts", async () => {
		const { db, engine } = await coreFixture();
		await engine.exec(`
			INSERT INTO kernel_runtime_events (
				id, organization_id, kind, conversation_id, run_id, created_at
			) VALUES
				('parent-1', 'org-1', 'message.received', 'conversation-1', 'run-old', '2026-07-31T10:00:00Z'),
				('parent-2', 'org-1', 'run.completed', 'conversation-1', 'run-old', '2026-07-31T10:02:00Z'),
				('parent-other', 'org-2', 'run.completed', 'conversation-1', 'run-old', '2026-07-31T10:00:00Z');
			INSERT INTO tedi_runtime_events (
				id, organization_id, tedi_id, kind, run_id, runtime_backend, created_at
			) VALUES
				('child-evt-1', 'org-1', 'tedi-1', 'submission.admitted', 'child-1', 'custom', '2026-07-31T10:00:00Z'),
				('child-evt-2', 'org-1', 'tedi-1', 'run.completed', 'child-1', 'custom', '2026-07-31T10:02:00Z'),
				('child-other', 'org-1', 'tedi-1', 'run.completed', 'child-2', 'custom', '2026-07-31T10:02:00Z');
		`);

		await expect(
			listKernelRuntimeEvents(db, {
				organizationId: "org-1",
				runId: "run-old",
				order: "asc",
			}),
		).resolves.toMatchObject([{ id: "parent-1" }, { id: "parent-2" }]);
		await expect(
			listKernelRuntimeEvents(db, {
				organizationId: "org-1",
				createdBefore: "2026-07-31T10:01:00Z",
				order: "desc",
			}),
		).resolves.toMatchObject([{ id: "parent-1" }]);
		const child = {
			organizationId: "org-1",
			tediId: "tedi-1",
			runId: "child-1",
		};
		await expect(
			listTediRuntimeEvents(db, { ...child, kinds: ["run.completed"] }),
		).resolves.toMatchObject([{ id: "child-evt-2" }]);
		await expect(countTediRuntimeEvents(db, child)).resolves.toBe(2);
	});

	it("uses the Postgres conversation/run index for the run-less event page", async () => {
		const statements: { query: string; params: unknown[] }[] = [];
		const { db, engine } = await coreFixture((query, params) =>
			statements.push({ query, params }),
		);
		await engine.exec(`
			INSERT INTO kernel_runtime_events (id,organization_id,kind,conversation_id,run_id,created_at)
			VALUES ('a','org-1','conversation.updated','conversation-1',NULL,'2026-07-31T10:00:00Z'),
			       ('b','org-1','conversation.updated','conversation-1',NULL,'2026-07-31T10:00:00Z'),
			       ('foreign','org-2','conversation.updated','conversation-1',NULL,'2026-07-31T10:00:00Z');
			INSERT INTO kernel_runtime_events (id,organization_id,kind,conversation_id,run_id)
			SELECT 'background-' || n,'org-1','run.started',
			       CASE WHEN n % 100 = 0 THEN 'conversation-1' ELSE 'background-' || n END,
			       CASE WHEN n % 100 = 1 THEN NULL ELSE 'run-' || n END
			FROM generate_series(1,10000) AS n;
			ANALYZE kernel_runtime_events;
		`);
		await expect(
			listKernelRuntimeEvents(db, {
				organizationId: "org-1",
				conversationId: "conversation-1",
				runIdNull: true,
				order: "asc",
				limit: 1,
				offset: 1,
			}),
		).resolves.toMatchObject([{ id: "b" }]);
		const { query, params } = statements[0]!;
		const plan = (await engine.query(`EXPLAIN ${query}`, params)).rows
			.map((row) => row["QUERY PLAN"])
			.join("\n");
		expect(plan).toContain(
			"idx_kernel_runtime_events_conversation_run_created",
		);
		expect(plan).not.toContain("Seq Scan");
	});
});

/**
 * Production `sqlite_stat1` on 23 Oct 2026: `organization_id = ?` and the
 * `(tedi_id, run_id)` prefix both estimate ~515 rows, so a four-kind `IN`
 * list (4 x 129) made the planner read the whole tenant through
 * `idx_tedi_runtime_events_org` (334k rows per call).
 */
function seedProductionRuntimeEventStatistics(sqlite: DatabaseSync): void {
	sqlite.exec(`
		ANALYZE;
		DELETE FROM sqlite_stat1 WHERE tbl = 'tedi_runtime_events';
		INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
			('tedi_runtime_events', 'idx_tedi_runtime_events_org', '646449 515'),
			('tedi_runtime_events', 'idx_tedi_runtime_events_created', '646449 2'),
			('tedi_runtime_events', 'idx_tedi_runtime_events_tedi_created', '646449 515 2'),
			('tedi_runtime_events', 'idx_tedi_runtime_events_conversation_created', '646449 515 515 1'),
			('tedi_runtime_events', 'idx_tedi_runtime_events_run_created', '646449 515 515 1'),
			('tedi_runtime_events', 'idx_tedi_runtime_events_run_kind_created', '646449 515 515 129 1'),
			('tedi_runtime_events', 'idx_tedi_runtime_events_kind_created', '646449 515 80 1');
		ANALYZE sqlite_master;
	`);
}

function captureStatements(sqlite: DatabaseSync): string[] {
	const statements: string[] = [];
	const prepare = sqlite.prepare.bind(sqlite);
	sqlite.prepare = ((query: string) => {
		if (/^\s*select/i.test(query)) statements.push(query);
		return prepare(query);
	}) as typeof sqlite.prepare;
	return statements;
}

function queryPlan(sqlite: DatabaseSync, statement: string): string {
	return (
		sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as Array<{
			detail: string;
		}>
	)
		.map((row) => row.detail)
		.join("\n");
}

describe("run-scoped runtime event reads under production statistics", () => {
	it("gets the latest event of one kind without sorting timestamp ties", async () => {
		const { db, sqlite } = fixture();
		seedProductionRuntimeEventStatistics(sqlite);
		const statements = captureStatements(sqlite);
		await listPartitionTediRuntimeEvents(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			runId: "run-1",
			kind: "run.started",
			order: "desc",
			limit: 1,
		});
		const plan = queryPlan(sqlite, statements.at(-1)!);
		expect(plan).toContain(
			"USING INDEX idx_tedi_runtime_events_org_run_kind_cursor (organization_id=? AND tedi_id=? AND run_id=? AND kind=?)",
		);
		expect(plan).not.toContain("TEMP B-TREE");
	});

	it("checks context-wake receipts using only the tenant-scoped run index", async () => {
		const { db, sqlite } = fixture();
		seedProductionRuntimeEventStatistics(sqlite);
		await insertTediRuntimeEvent(db, {
			id: "receipt",
			organizationId: "org-1",
			tediId: "tedi-1",
			runId: "run-1",
			kind: "run.completed",
			runtimeBackend: "custom",
			createdAt: "2026-07-31T10:00:00Z",
		});
		const statements = captureStatements(sqlite);
		const input = {
			organizationId: "org-1",
			tediId: "tedi-1",
			runId: "run-1",
			kinds: ["run.started", "run.completed", "run.failed", "run.canceled"],
		} as const;
		await expect(hasPartitionTediEvent(db, input)).resolves.toBe(true);
		const statement = statements.at(-1)!;
		expect(queryPlan(sqlite, statement)).toContain(
			"USING COVERING INDEX idx_tedi_runtime_events_org_run_kind_cursor (organization_id=? AND tedi_id=? AND run_id=? AND kind=?)",
		);
		await expect(
			hasPartitionTediEvent(db, { ...input, organizationId: "org-2" }),
		).resolves.toBe(false);
		await expect(
			hasPartitionTediEvent(db, { ...input, kinds: ["message.completed"] }),
		).resolves.toBe(false);
	});

	it("reads a run set once and pages the combined tail on the run index", async () => {
		const { db, sqlite } = fixture();
		seedProductionRuntimeEventStatistics(sqlite);
		sqlite.exec(`
			INSERT INTO tedi_runtime_events (id, organization_id, tedi_id, kind, run_id, runtime_backend, created_at) VALUES
				('e-1', 'org-1', 'tedi-1', 'message.completed', 'run-1', 'custom', '2026-07-31T10:00:00Z'),
				('e-2', 'org-1', 'tedi-1', 'message.completed', 'run-2', 'custom', '2026-07-31T10:00:02Z'),
				('e-3', 'org-1', 'tedi-1', 'message.completed', 'run-3', 'custom', '2026-07-31T10:00:03Z'),
				('e-4', 'org-1', 'tedi-1', 'message.delta', 'run-2', 'custom', '2026-07-31T10:00:04Z');
		`);
		const statements = captureStatements(sqlite);
		const input = {
			organizationId: "org-1",
			tediId: "tedi-1",
			runIds: ["run-1", "run-2", "run-2"],
			kinds: ["message.completed"],
			order: "desc",
			limit: 1,
		} satisfies Parameters<typeof listPartitionTediRuntimeEvents>[1];
		for (const read of [
			listPartitionTediEvents,
			listPartitionTediRuntimeEvents,
		]) {
			await expect(read(db, input)).resolves.toMatchObject([{ id: "e-2" }]);
			expect(statements).toHaveLength(1);
			expect(queryPlan(sqlite, statements.pop()!)).toContain(
				"USING INDEX idx_tedi_runtime_events_run_created (tedi_id=? AND run_id=?)",
			);
		}
	});

	it("seeks the conversation and kind cursor without sorting a tedi's history", async () => {
		const { db, sqlite } = fixture();
		seedProductionRuntimeEventStatistics(sqlite);
		const createdAt = "2026-07-31T10:00:00Z";
		const conversationId = "conversation-1";
		await insertTediRuntimeEvent(db, {
			id: "e-1",
			organizationId: "org-1",
			tediId: "tedi-1",
			conversationId,
			kind: "message.completed",
			runtimeBackend: "custom",
			createdAt,
		});
		const statements = captureStatements(sqlite);
		const rows = await listPartitionTediRuntimeEvents(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			conversationId,
			kind: "message.completed",
			before: { createdAt, id: "e-2" },
			order: "desc",
			limit: 25,
		});
		expect(rows.map((row) => row.id)).toEqual(["e-1"]);
		const plan = queryPlan(sqlite, statements[0]!);
		expect(plan).toContain(
			"USING INDEX idx_tedi_runtime_events_conversation_kind_cursor (tedi_id=? AND conversation_id=? AND kind=? AND (created_at,id)<(?,?))",
		);
		expect(plan).not.toContain("TEMP B-TREE");
	});
});

it.each([
	{
		label: "a list of kinds",
		kinds: [
			"run.started",
			"run.completed",
			"run.failed",
			"run.canceled",
		] satisfies Parameters<typeof listPartitionTediRuntimeEvents>[1]["kinds"],
	},
	{ label: "no kind filter", kinds: undefined },
])(
	"pins the conversation index for partition reads with $label",
	async ({ kinds }) => {
		const { db, sqlite } = fixture();
		seedProductionRuntimeEventStatistics(sqlite);
		const statements = captureStatements(sqlite);
		await listPartitionTediRuntimeEvents(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			conversationId: "conversation-1",
			kinds,
			order: "desc",
			limit: 25,
		});
		const statement = statements[0]!;
		expect(statement).toContain(
			"INDEXED BY idx_tedi_runtime_events_conversation_created",
		);
		expect(queryPlan(sqlite, statement)).toContain(
			"USING INDEX idx_tedi_runtime_events_conversation_created (tedi_id=? AND conversation_id=?)",
		);
	},
);

it("finds only unambiguous completed receipts for the tenant and revision", async () => {
	const { db } = await coreFixture();
	const target = {
		organizationId: "org-1",
		outputId: "output-1",
		revisionId: "revision-1",
	};
	const match = {
		id: "match",
		organizationId: target.organizationId,
		conversationId: "conversation-1",
		status: "completed" as const,
		outputRevisionId: target.revisionId,
		metadata: {
			kernelOutputReceipt: {
				outputId: target.outputId,
				revisionId: target.revisionId,
			},
		},
	};
	await db.insert(kernelRuntimeRuns).values([
		match,
		{ ...match, id: "foreign", organizationId: "org-2" },
		{ ...match, id: "other-revision", outputRevisionId: "revision-2" },
		{ ...match, id: "missing-revision", outputRevisionId: null },
		{ ...match, id: "failed", status: "failed" },
		{
			...match,
			id: "other-output",
			metadata: { kernelOutputReceipt: { outputId: "output-2" } },
		},
	]);
	expect(await findKernelRuntimeRunForOutputRevision(db, target)).toEqual({
		id: match.id,
		conversationId: match.conversationId,
	});
	await db.insert(kernelRuntimeRuns).values({ ...match, id: "second-match" });
	expect(await findKernelRuntimeRunForOutputRevision(db, target)).toBeNull();
});
