import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { tediArtifacts } from "../schema/tedi-artifacts";
import { chatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { workDue } from "../schema/work-due";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import {
	corePostgresMigrations,
	createTestPostgres,
} from "../test/test-postgres";
import {
	buildInsertKernelRuntimeEventStatement,
	insertKernelRuntimeEventIfAbsent,
	KernelRuntimeEventConflictError,
	updateKernelRuntimeEventMetadata,
} from "./kernel-runtime-events/writes";
import { listKernelRuntimeEvents } from "./kernel-runtime-events/reads";
import {
	countKernelConversationTitleGuardEvents,
	findKernelRunAssistantReply,
	getKernelRuntimeEventById,
} from "./kernel-runtime-events/single-run-reads";
import { listHomeRunFinishedEvents } from "./kernel-runtime-events/home-run-finished";
import { listTediArtifacts } from "./kernel-runtime-events/artifact-reads";
import { listTediRuntimeEvents } from "./kernel-runtime-events/tedi-reads";

it("indexes existing D1 replies without reading event rows at lookup time", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec(`
			CREATE TABLE kernel_runtime_events (
				id TEXT PRIMARY KEY, organization_id TEXT, run_id TEXT,
				conversation_id TEXT, message_id TEXT, kind TEXT, payload TEXT, created_at TEXT
			);
			INSERT INTO kernel_runtime_events VALUES
				('a', 'org', 'run', 'conversation', 'answer', 'message.completed',
				 '{"role":"assistant","content":"Done"}', '2026-01-01 00:00:00'),
				('b', 'org', 'run', 'conversation', 'answer', 'message.completed',
				 '{"role":"assistant","content":"Done"}', '2026-01-01 00:00:00'),
				('malformed', 'org', 'run', 'conversation', 'answer', 'message.completed',
				 '{', '2026-01-01T01:00:00Z');
		`);
		for (const statement of d1MigrationStatements(
			"20261221032212_kernel_assistant_reply_lookup",
		))
			sqlite.exec(statement);
		const tableRootPage = sqlite
			.prepare(
				"SELECT rootpage FROM sqlite_schema WHERE name = 'kernel_runtime_events'",
			)
			.get()?.rootpage;
		const plan: string[] = [];
		const functions: string[] = [];
		const db = createDbClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					const bindings = Array((query.match(/\?/g) ?? []).length).fill(null);
					const rows = sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(...bindings);
					plan.push(...rows.map((row) => String(row.detail)));
					const ops = sqlite.prepare(`EXPLAIN ${query}`).all(...bindings);
					const tableCursors = new Set(
						ops
							.filter(
								(op) => op.opcode === "OpenRead" && op.p2 === tableRootPage,
							)
							.map((op) => op.p1),
					);
					expect(
						ops.filter(
							(op) => op.opcode === "Column" && tableCursors.has(op.p1),
						),
					).toEqual([]);
					for (const op of ops)
						if (op.opcode === "Function" || op.opcode === "PureFunc")
							functions.push(String(op.p4));
				},
			}),
		);
		const reply = await findKernelRunAssistantReply(db, {
			organizationId: "org",
			conversationId: "conversation",
			runId: "run",
			messageId: "answer",
			notBefore: "2026-01-01",
		});
		expect(reply).toEqual({ id: "b", createdAt: "2026-01-01 00:00:00" });
		// SQLite 3.53 omits COVERING even though the bytecode reads only index
		// columns. The top-one sort preserves text ordering for legacy timestamps.
		expect(plan).toContainEqual(
			expect.stringMatching(
				/^SEARCH kernel_runtime_events USING (?:COVERING )?INDEX idx_kernel_runtime_events_assistant_reply_lookup \(organization_id=\? AND run_id=\? AND conversation_id=\? AND message_id=\? AND assistant_reply_julian>\?\)$/,
			),
		);
		expect(functions).toEqual(["julianday(-1)"]);
	} finally {
		sqlite.close();
	}
});

// Relative to now: the D1 work_due backfill only queues runs from the last
// seven days, so a fixed date made this test start failing a week later.
const base = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
const plus = (minutes: number) =>
	new Date(base + minutes * 60_000).toISOString();
const at = plus(0);
const scope = { organizationId: "org" };
const priorEvents = `
	INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,run_id,kind,runtime_backend,created_at)
	VALUES ('backfill-start','org','tedi','backfill','run.started','custom','${at}'),
	 ('backfill-terminal','org','tedi','backfill','run.completed','custom','${at}'),
	 ('backfill-pending','org','tedi','backfill-pending','run.started','custom','${at}');
`;
const tediEvent = (
	id: string,
	runId: string,
	kind: "run.started" | "run.completed" | "run.failed" | "message.completed",
	createdAt = at,
) => ({
	id,
	...scope,
	tediId: "tedi",
	runId,
	kind,
	runtimeBackend: "custom" as const,
	createdAt,
});
// Use the installed D1 trigger definitions, not a simplified test copy.
const d1MigrationStatements = (name: string) =>
	readFileSync(
		new URL(`../../drizzle/${name}/migration.sql`, import.meta.url),
		"utf8",
	).split("--> statement-breakpoint");

for (const store of ["d1", "postgres"] as const)
	describe(`runtime events ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = new DatabaseSync(":memory:");
				sqlite.exec(`
					PRAGMA foreign_keys = ON;
					CREATE TABLE organizations(id TEXT PRIMARY KEY);
					CREATE TABLE tedis(id TEXT PRIMARY KEY);
					INSERT INTO organizations VALUES ('org'),('other');
					INSERT INTO tedis VALUES ('tedi'),('other-tedi');
				`);
				for (const table of [
					kernelRuntimeRuns,
					kernelRuntimeEvents,
					tediRuntimeEvents,
					tediArtifacts,
					chatDispatchIdempotency,
					workDue,
				])
					for (const ddl of tableDdl(table, {
						expressionIndexes: table === kernelRuntimeEvents,
					}))
						sqlite.exec(ddl);
				sqlite.exec(priorEvents);
				for (const statement of d1MigrationStatements(
					"20261116000545_d1_recovery_read_indexes",
				))
					if (
						statement.includes("CREATE TRIGGER") ||
						/^\s*UPDATE tedi_runtime_events AS started/.test(statement)
					)
						sqlite.exec(statement);
				for (const statement of d1MigrationStatements(
					"20261125155337_work_due",
				))
					if (
						/CREATE TRIGGER work_due_orphan_run_sweep_/.test(statement) ||
						(/^\s*INSERT INTO work_due/.test(statement) &&
							statement.includes("'orphan-run-sweep'"))
					)
						sqlite.exec(statement);
				db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
				close = () => sqlite.close();
			} else {
				const fixture = await createTestPostgres();
				db = fixture.db;
				close = fixture.close;
				// The entire generated migration keeps real constraints and parent tables.
				const eventDdl: string[] = [];
				for (const migration of corePostgresMigrations())
					for (const ddl of migration.sql)
						if (ddl.includes("CREATE FUNCTION tedi_runtime_mark_terminal_seen"))
							eventDdl.push(ddl);
						else await fixture.engine.exec(ddl);
				await fixture.engine.exec(`
					INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other');
					INSERT INTO tedis(id,organization_id,name,slug) VALUES
					 ('tedi','org','Tedi','tedi'),('other-tedi','other','Other','other');
				`);
				await fixture.engine.exec(priorEvents);
				for (const ddl of eventDdl) await fixture.engine.exec(ddl);
			}
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("backfills existing starts without reopening terminal runs", async () => {
			const events = coreTable(db, tediRuntimeEvents);
			const due = coreTable(db, workDue);
			expect(
				await db.select().from(events).where(eq(events.id, "backfill-start")),
			).toMatchObject([{ terminalSeen: 1 }]);
			expect(
				await db.select().from(due).where(eq(due.objectId, "backfill-start")),
			).toEqual([]);
			expect(
				await db.select().from(due).where(eq(due.objectId, "backfill-pending")),
			).toMatchObject([{ dueAt: plus(12) }]);
		});

		it("composes cause-bound inserts, preserves JSON/nulls and fences replay across tenants", async () => {
			const cause = {
				id: "cause",
				...scope,
				kind: "message.received" as const,
				conversationId: "conversation",
				runId: "run",
				createdAt: at,
			};
			const child = {
				id: "child",
				...scope,
				kind: "message.completed" as const,
				conversationId: "conversation",
				runId: "run",
				causeEventId: "cause",
				payload: { message: { content: "Hello Ä" } },
				runtimeMetadata: { traceId: "trace" },
				createdAt: at,
			};
			const [first, second] = await db.batch([
				buildInsertKernelRuntimeEventStatement(db, cause),
				buildInsertKernelRuntimeEventStatement(db, child),
			]);
			expect(first[0]).toMatchObject({
				id: "cause",
				payload: null,
				runtimeMetadata: null,
			});
			expect(second[0]).toMatchObject({
				causeEventId: "cause",
				payload: child.payload,
				traceId: "trace",
			});
			expect(await insertKernelRuntimeEventIfAbsent(db, child)).toMatchObject({
				inserted: false,
				row: { id: "child" },
			});
			await expect(
				insertKernelRuntimeEventIfAbsent(db, {
					...child,
					organizationId: "other",
				}),
			).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
			await expect(
				insertKernelRuntimeEventIfAbsent(db, {
					...child,
					id: "missing",
					causeEventId: "absent",
				}),
			).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
			expect(
				await getKernelRuntimeEventById(
					db,
					{ organizationId: "other" },
					"child",
				),
			).toBeUndefined();
			await updateKernelRuntimeEventMetadata(db, scope, "child", {
				traceId: "updated",
			});
			expect(await getKernelRuntimeEventById(db, scope, "child")).toMatchObject(
				{ traceId: "updated" },
			);
		});

		it("finds only a non-blank assistant reply of the run after the attempt start", async () => {
			// Another tenant keeps these rows out of the org-wide reads below.
			const reply = (
				id: string,
				minutes: number,
				payload: { role: string; content: string | number },
				messageId = "answer",
			) => ({
				id,
				organizationId: "other",
				kind: "message.completed" as const,
				conversationId: "reply-conversation",
				runId: "reply-run",
				messageId,
				payload,
				createdAt: plus(minutes),
			});
			for (const event of [
				reply("reply-early", 1, { role: "assistant", content: "Old" }),
				reply("reply-blank", 3, { role: "assistant", content: " \n\t " }),
				reply("reply-number", 4, { role: "assistant", content: 7 }),
				reply("reply-user", 5, { role: "user", content: "Question" }),
				reply(
					"reply-other",
					6,
					{ role: "assistant", content: "Other" },
					"other",
				),
			])
				await insertKernelRuntimeEventIfAbsent(db, event);
			const find = (notBefore = plus(2)) =>
				findKernelRunAssistantReply(db, {
					organizationId: "other",
					conversationId: "reply-conversation",
					runId: "reply-run",
					messageId: "answer",
					notBefore,
				});
			expect(await find()).toBeUndefined();
			await insertKernelRuntimeEventIfAbsent(
				db,
				reply("reply-final", 7, { role: "assistant", content: " Done " }),
			);
			expect(await find()).toEqual({ id: "reply-final", createdAt: plus(7) });
			expect(await find(plus(7).replace(".000Z", "Z"))).toEqual({
				id: "reply-final",
				createdAt: plus(7),
			});
			const legacy = {
				...reply("reply-legacy", 8, { role: "assistant", content: "Legacy" }),
				createdAt: plus(8).replace("T", " ").replace(".000Z", ""),
			};
			await insertKernelRuntimeEventIfAbsent(db, legacy);
			expect(await find(plus(8))).toEqual({
				id: legacy.id,
				createdAt: legacy.createdAt,
			});
			expect(await find(plus(9))).toBeUndefined();
		});

		it("searches nested message JSON, keeps ASCII folding and offset-only pagination", async () => {
			const search = (query: string) =>
				listKernelRuntimeEvents(db, {
					...scope,
					messageSearch: { conversationIds: ["conversation"], query },
					order: "asc",
				});
			expect((await search("HELLO")).map((row) => row.id)).toEqual(["child"]);
			expect((await search("Ä")).map((row) => row.id)).toEqual(["child"]);
			expect(await search("ä")).toEqual([]);
			expect(
				(
					await listKernelRuntimeEvents(db, {
						...scope,
						order: "asc",
						offset: 1,
					})
				).map((row) => row.id),
			).toEqual(["child"]);
			await insertKernelRuntimeEventIfAbsent(db, {
				id: "title",
				...scope,
				kind: "conversation.updated",
				conversationId: "conversation",
				payload: { conversation: { title: "Title" } },
				createdAt: at,
			});
			expect(
				await countKernelConversationTitleGuardEvents(db, {
					...scope,
					conversationId: "conversation",
				}),
			).toEqual(
				new Map([
					["conversation.updated", 1],
					["message.completed", 1],
				]),
			);
		});

		it("reads large run sets once with global ordering and scope", async () => {
			const events = coreTable(db, tediRuntimeEvents);
			await db.insert(events).values([
				tediEvent("set-a", "set-a", "message.completed"),
				tediEvent("set-b", "set-b", "message.completed", plus(1)),
				{
					id: "set-foreign",
					organizationId: "other",
					tediId: "other-tedi",
					runId: "set-b",
					kind: "message.completed",
					runtimeBackend: "custom",
					createdAt: plus(2),
				},
			]);
			const ids = [
				...Array.from({ length: 150 }, (_, i) => `absent-${i}`),
				"set-a",
				"set-b",
				"set-b",
			];
			expect(
				(
					await listTediRuntimeEvents(db, {
						...scope,
						tediId: "tedi",
						runIds: ids,
						order: "desc",
						offset: 1,
						limit: 1,
					})
				).map((row) => row.id),
			).toEqual(["set-a"]);
			expect(
				await listTediRuntimeEvents(db, {
					...scope,
					tediId: "tedi",
					runIds: [],
				}),
			).toEqual([]);
			await db.insert(coreTable(db, tediArtifacts)).values([
				{
					id: "artifact-a",
					...scope,
					tediId: "tedi",
					runId: "set-a",
					kind: "file",
					name: "A",
					createdAt: at,
				},
				{
					id: "artifact-b",
					...scope,
					tediId: "tedi",
					runId: "set-b",
					kind: "file",
					name: "B",
					createdAt: at,
				},
			]);
			expect(
				(
					await listTediArtifacts(db, {
						...scope,
						tediId: "tedi",
						runIds: ids,
						limit: 1,
					})
				).map((row) => row.id),
			).toEqual(["artifact-b"]);
		});

		it("groups parent, direct-child and planned-child notices with owner/cursor filters", async () => {
			await db.insert(coreTable(db, kernelRuntimeRuns)).values({
				id: "parent",
				...scope,
				conversationId: "feed",
				delegatedTediId: "tedi",
				childRunId: "direct",
				metadata: {
					ownerHostSessionId: "owner",
					homePlan: {
						assignments: [{ childRunId: "planned", ownerTediId: "tedi" }],
					},
				},
			});
			await insertKernelRuntimeEventIfAbsent(db, {
				id: "own-finish",
				...scope,
				kind: "run.completed",
				conversationId: "feed",
				runId: "parent",
				createdAt: at,
			});
			await db
				.insert(coreTable(db, tediRuntimeEvents))
				.values([
					tediEvent("direct-finish", "direct", "run.completed"),
					tediEvent("planned-finish", "planned", "run.failed"),
				]);
			const rows = await listHomeRunFinishedEvents(db, {
				...scope,
				conversationId: "feed",
				ownerHostSessionId: "owner",
				limit: 10,
			});
			expect(rows.map((row) => row.id)).toEqual([
				"direct-finish",
				"own-finish",
				"planned-finish",
			]);
			expect(
				await listHomeRunFinishedEvents(db, {
					...scope,
					runId: "planned",
					ownerHostSessionId: "owner",
					limit: 10,
				}),
			).toMatchObject([{ parentRunId: "parent", status: "failed" }]);
			expect(
				await listHomeRunFinishedEvents(db, {
					...scope,
					ownerHostSessionId: "foreign",
					limit: 10,
				}),
			).toEqual([]);
			expect(
				(
					await listHomeRunFinishedEvents(db, {
						...scope,
						after: { at, id: "own-finish" },
						limit: 10,
					})
				).map((row) => row.id),
			).toEqual(["planned-finish"]);
		});

		it("maintains monotonic terminal markers and due rows across rotation and rollback", async () => {
			const events = coreTable(db, tediRuntimeEvents);
			const due = coreTable(db, workDue);
			await db
				.insert(events)
				.values(tediEvent("start", "terminal", "run.started"));
			expect(
				await db.select().from(due).where(eq(due.objectId, "start")),
			).toMatchObject([{ dueAt: plus(12) }]);
			await db
				.insert(events)
				.values(tediEvent("terminal", "terminal", "run.completed"));
			expect(
				await db.select().from(events).where(eq(events.id, "start")),
			).toMatchObject([{ terminalSeen: 1 }]);
			expect(
				await db.select().from(due).where(eq(due.objectId, "start")),
			).toEqual([]);
			await db.delete(events).where(eq(events.id, "terminal"));
			expect(
				await db.select().from(events).where(eq(events.id, "start")),
			).toMatchObject([{ terminalSeen: 1 }]);
			await db
				.insert(events)
				.values(tediEvent("early-terminal", "late-start", "run.completed"));
			await db
				.insert(events)
				.values(tediEvent("late-start", "late-start", "run.started"));
			expect(
				await db.select().from(due).where(eq(due.objectId, "late-start")),
			).toEqual([]);
			await expect(
				db.batch([
					db
						.insert(events)
						.values(tediEvent("rolled-back", "rollback", "run.started")),
					db
						.insert(events)
						.values(tediEvent("start", "conflict", "run.started")),
				]),
			).rejects.toThrow();
			expect(
				await db.select().from(events).where(eq(events.id, "rolled-back")),
			).toEqual([]);
		});
	});
