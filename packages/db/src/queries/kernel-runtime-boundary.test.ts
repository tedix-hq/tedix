import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	countTediRuntimeEvents,
	listTediRuntimeEvents,
} from "./kernel-runtime-events/tedi-reads";
import {
	insertKernelRuntimeEventIfAbsent,
	KernelRuntimeEventConflictError,
	updateKernelRuntimeEventMetadata,
} from "./kernel-runtime-events/writes";
import { listKernelRuntimeEvents } from "./kernel-runtime-events/reads";
import {
	insertTediRuntimeEvent,
	listTediRuntimeEventsForRouter,
} from "./tedi-runtime-events";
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
			kernelRuntimeRuns,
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

function seedRuns(sqlite: DatabaseSync): void {
	sqlite.exec(`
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
	it("atomically binds immutable same-organization event causes", async () => {
		const { db } = fixture();
		await insertKernelRuntimeEventIfAbsent(db, {
			id: "cause",
			organizationId: "org-1",
			kind: "message.received",
			conversationId: "conversation-1",
		});
		const child = await insertKernelRuntimeEventIfAbsent(db, {
			id: "child",
			organizationId: "org-1",
			kind: "run.started",
			conversationId: "conversation-1",
			causeEventId: "cause",
		});
		expect(child).toMatchObject({
			inserted: true,
			row: { id: "child", causeEventId: "cause" },
		});
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "child",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
				causeEventId: "cause",
			}),
		).resolves.toMatchObject({
			inserted: false,
			row: { causeEventId: "cause" },
		});
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "child",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
			}),
		).resolves.toMatchObject({
			inserted: false,
			row: { causeEventId: "cause" },
		});
		await insertKernelRuntimeEventIfAbsent(db, {
			id: "cause-b",
			organizationId: "org-1",
			kind: "message.received",
			conversationId: "conversation-1",
		});
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "child",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
				causeEventId: "cause-b",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "empty-cause",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
				causeEventId: "",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
		for (const [id, organizationId, causeEventId] of [
			["missing-child", "org-1", "missing"],
			["cross-org-child", "org-2", "cause"],
			["self", "org-1", "self"],
		] as const)
			await expect(
				insertKernelRuntimeEventIfAbsent(db, {
					id,
					organizationId,
					kind: "run.started",
					conversationId: "conversation-1",
					causeEventId,
				}),
			).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
	});

	it("rejects explicit cause changes while omitted replay preserves legacy null", async () => {
		const { db } = fixture();
		await insertKernelRuntimeEventIfAbsent(db, {
			id: "cause",
			organizationId: "org-1",
			kind: "message.received",
			conversationId: "conversation-1",
		});
		await insertKernelRuntimeEventIfAbsent(db, {
			id: "legacy",
			organizationId: "org-1",
			kind: "run.started",
			conversationId: "conversation-1",
		});
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "legacy",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
				causeEventId: "cause",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "legacy",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
			}),
		).resolves.toMatchObject({
			inserted: false,
			row: { causeEventId: null },
		});
		await insertKernelRuntimeEventIfAbsent(db, {
			id: "foreign-id",
			organizationId: "org-2",
			kind: "run.started",
			conversationId: "conversation-1",
		});
		await expect(
			insertKernelRuntimeEventIfAbsent(db, {
				id: "foreign-id",
				organizationId: "org-1",
				kind: "run.started",
				conversationId: "conversation-1",
			}),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
	});
	it("projects metadata trace ids into indexed runtime columns", async () => {
		const { db } = fixture();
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

		await updateKernelRuntimeEventMetadata(
			db,
			{ organizationId: "org-1" },
			"kernel-trace",
			{
				traceId: "trace-kernel-updated",
			},
		);
		await expect(
			listKernelRuntimeEvents(db, {
				organizationId: "org-1",
				id: "kernel-trace",
			}),
		).resolves.toMatchObject([{ traceId: "trace-kernel-updated" }]);
	});

	it("keeps run reads tenant-scoped, ordered, and patchable through D1", async () => {
		const { db, sqlite } = fixture();
		seedRuns(sqlite);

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
				('c', 'org-1', 'run.started', 'conversation-1', 'run-1', '2026-07-31T10:00:00Z'),
				('d', 'org-2', 'conversation.updated', 'conversation-1', NULL, '2026-07-31T10:00:00Z'),
				('e', 'org-1', 'conversation.updated', 'conversation-2', NULL, '2026-07-31T10:00:00Z');
		`);
		expect(
			(
				await listKernelRuntimeEvents(db, {
					organizationId: "org-1",
					conversationId: "conversation-1",
					runIdNull: true,
					order: "asc",
					limit: 1,
					offset: 1,
				})
			).map((row) => row.id),
		).toEqual(["b"]);
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN SELECT * FROM kernel_runtime_events
			WHERE organization_id = ? AND conversation_id = ? AND run_id IS NULL
			ORDER BY created_at, id LIMIT ? OFFSET ?`)
			.all("org-1", "conversation-1", 1, 1);
		expect(plan).toEqual([
			expect.objectContaining({
				detail: expect.stringContaining(
					"USING INDEX idx_kernel_runtime_events_conversation_run_created (organization_id=? AND conversation_id=? AND run_id=?)",
				),
			}),
		]);
		sqlite.close();
	});

	it("preserves parent and child event cursor ordering and receipt counts", async () => {
		const { db, sqlite } = fixture();
		seedRuns(sqlite);
		sqlite.exec(`
			INSERT INTO kernel_runtime_events (
				id, organization_id, kind, conversation_id, run_id, created_at
			) VALUES
				('parent-1', 'org-1', 'message.received', 'conversation-1', 'run-old', '2026-07-31T10:00:00Z'),
				('parent-2', 'org-1', 'run.completed', 'conversation-1', 'run-old', '2026-07-31T10:02:00Z'),
				('parent-other', 'org-2', 'run.completed', 'conversation-1', 'run-other-org', '2026-07-31T10:03:00Z');
			INSERT INTO tedi_runtime_events (
				id, organization_id, tedi_id, kind, run_id, runtime_backend, created_at
			) VALUES
				('child-evt-1', 'org-1', 'tedi-1', 'submission.admitted', 'child-1', 'custom', '2026-07-31T10:00:00Z'),
				('child-evt-2', 'org-1', 'tedi-1', 'run.completed', 'child-1', 'custom', '2026-07-31T10:02:00Z');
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
		await expect(
			listTediRuntimeEvents(db, {
				organizationId: "org-1",
				tediId: "tedi-1",
				runId: "child-1",
				kinds: ["run.completed"],
				order: "desc",
			}),
		).resolves.toMatchObject([{ id: "child-evt-2" }]);
		await expect(
			countTediRuntimeEvents(db, {
				organizationId: "org-1",
				tediId: "tedi-1",
				runId: "child-1",
			}),
		).resolves.toBe(2);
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
		await listTediRuntimeEventsForRouter(db, {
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

	it("keeps the context-wake receipt read on the run index", async () => {
		const { db, sqlite } = fixture();
		seedProductionRuntimeEventStatistics(sqlite);
		const statements = captureStatements(sqlite);
		await listTediRuntimeEvents(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			runId: "run-1",
			kinds: ["run.started", "run.completed", "run.failed", "run.canceled"],
			limit: 1,
		});
		const statement = statements.at(-1)!;
		expect(queryPlan(sqlite, statement)).toContain(
			"USING INDEX idx_tedi_runtime_events_run_kind_created (tedi_id=? AND run_id=? AND kind=?)",
		);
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
		const rows = await listTediRuntimeEvents(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			runIds: ["run-1", "run-2", "run-2"],
			kinds: ["message.completed"],
			order: "desc",
			limit: 1,
		});
		expect(rows.map((row) => row.id)).toEqual(["e-2"]);
		expect(statements).toHaveLength(1);
		for (const statement of statements) {
			expect(statement).toContain(
				'"tedi_runtime_events"."run_id" IN (SELECT value FROM json_each(?)',
			);
			expect(queryPlan(sqlite, statement)).toMatch(
				/USING INDEX idx_tedi_runtime_events_run(_kind)?_created \(tedi_id=\? AND run_id=\?\)/,
			);
		}
		const routerRows = await listTediRuntimeEventsForRouter(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			runIds: ["run-2", "run-3"],
			kinds: ["message.completed"],
			order: "desc",
			limit: 5,
		});
		expect(routerRows.map((row) => row.id)).toEqual(["e-3", "e-2"]);
		expect(statements.slice(1)).toHaveLength(1);
		expect(queryPlan(sqlite, statements[1]!)).toContain(
			"USING INDEX idx_tedi_runtime_events_run_created (tedi_id=? AND run_id=?)",
		);
	});

	it("leaves kind on the index for reads that are not run-scoped", async () => {
		const { db, sqlite } = fixture();
		const statements = captureStatements(sqlite);
		await listTediRuntimeEvents(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			runIdPrefix: "run-",
			kinds: ["message.completed"],
			limit: 5,
		});
		expect(statements.at(-1)).toContain('"tedi_runtime_events"."kind" in (?)');
		expect(statements.at(-1)).not.toContain("+");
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
		const rows = await listTediRuntimeEventsForRouter(db, {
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

describe("Home output authoring lookup", () => {
	const target = {
		organizationId: "org-1",
		outputId: "output-1",
		revisionId: "revision-1",
	};
	const receipt = {
		kernelEvidence: {
			toolName: "os.create_os_output",
			data: { truncated: true },
		},
		kernelOutputReceipt: { outputId: "output-1", revisionId: "revision-1" },
	};
	function seed(
		sqlite: DatabaseSync,
		id: string,
		metadata: unknown,
		{
			status = "completed",
			outputRevisionId = "revision-1" as string | null,
		} = {},
	) {
		sqlite
			.prepare(
				"INSERT INTO kernel_runtime_runs(id, organization_id, conversation_id, status, metadata, output_revision_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
			)
			.run(
				id,
				"org-1",
				"conversation-1",
				status,
				JSON.stringify(metadata),
				outputRevisionId,
				"2026-09-20",
				"2026-09-20",
			);
	}
	it("matches the recorded revision, scopes tenants and revisions, rejects ambiguity", async () => {
		const { db, sqlite } = fixture();
		seed(sqlite, "run-1", receipt);
		expect(await findKernelRuntimeRunForOutputRevision(db, target)).toEqual({
			id: "run-1",
			conversationId: "conversation-1",
		});
		expect(
			await findKernelRuntimeRunForOutputRevision(db, {
				...target,
				organizationId: "org-2",
			}),
		).toBeNull();
		expect(
			await findKernelRuntimeRunForOutputRevision(db, {
				...target,
				revisionId: "other",
			}),
		).toBeNull();
		seed(sqlite, "run-2", receipt);
		expect(await findKernelRuntimeRunForOutputRevision(db, target)).toBeNull();
		sqlite.close();
	});
	it("rejects a receipt for another output", async () => {
		const { db, sqlite } = fixture();
		seed(sqlite, "run-1", {
			...receipt,
			kernelOutputReceipt: { outputId: "other", revisionId: "revision-1" },
		});
		expect(await findKernelRuntimeRunForOutputRevision(db, target)).toBeNull();
		sqlite.close();
	});
	it("ignores runs without the indexed revision column", async () => {
		const { db, sqlite } = fixture();
		seed(sqlite, "run-1", receipt, { outputRevisionId: null });
		expect(await findKernelRuntimeRunForOutputRevision(db, target)).toBeNull();
		sqlite.close();
	});
	it("rejects failed runs", async () => {
		const { db, sqlite } = fixture();
		seed(sqlite, "run-1", receipt, { status: "failed" });
		expect(await findKernelRuntimeRunForOutputRevision(db, target)).toBeNull();
		sqlite.close();
	});
});
