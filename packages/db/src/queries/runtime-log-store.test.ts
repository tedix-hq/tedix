/**
 * Merged reads across the main database and the logs database for the
 * runtime event and artifact tables, which the retention job's
 * `move_to_logs_db` mode spreads across both stores.
 */

import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbClient } from "../client";
import { configureLogStore } from "../log-stores";
import { postgresClientView } from "../core-store/client";
import { organizations } from "../schema-pg/tables/access";
import {
	kernelRuntimeEvents as pgKernelRuntimeEvents,
	kernelRuntimeRuns as pgKernelRuntimeRuns,
} from "../schema-pg/tables/kernel";
import {
	skillEntries,
	skillRunArtifacts as pgSkillRunArtifacts,
	skillRuns,
} from "../schema-pg/tables/skills";
import {
	tediRuntimeEvents as pgTediRuntimeEvents,
	tedis,
} from "../schema-pg/tables/tedis";
import { skillRunArtifacts } from "../schema/cognitive";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { logPartition } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "../utils/log-archive";
import { getTediRuntimeEventById } from "./tedi-runtime-event-writes";
import { listTediRuntimeEventsForRouter } from "./tedi-runtime-events";
import { listTediConversationTranscriptRows } from "./tedi-conversations";
import { kernelConversationStartedInKeepWindow } from "./kernel-run-reads";
import { listKernelRuntimeEvents } from "./kernel-runtime-events/reads";
import { getKernelRuntimeEventById } from "./kernel-runtime-events/single-run-reads";
import { listTediRuntimeEvents } from "./kernel-runtime-events/tedi-reads";
import { getRunArtifact, listRunArtifactsPage } from "./artifact-reads";

const ORG = "org-fictional-lighthouse";
const OTHER_ORG = "org-other";
const TEDI = "tedi-ada";
const scope = { organizationId: ORG, tediId: TEDI };

/** A source over in-memory pages; like every source, it applies `filters`. */
function archiveSource(
	readPage: LogArchiveSource["readPage"],
): LogArchiveSource {
	return {
		readPage: async <T>(request: LogArchiveReadRequest) => {
			const page = await readPage<T>(request);
			const conditions = Object.entries(request.filters ?? {}).map(
				([column, condition]) =>
					[
						column.replace(/_(.)/g, (_, letter) => letter.toUpperCase()),
						condition,
					] as const,
			);
			return {
				...page,
				rows: page.rows.filter((row) =>
					conditions.every(([field, condition]) =>
						condition.in?.includes(
							(row as Record<string, unknown>)[field] as string,
						),
					),
				),
			};
		},
		listPartitions: async () => [],
		receipt: async () => null,
	};
}

function store() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		[tediRuntimeEvents, kernelRuntimeEvents, skillRunArtifacts, logPartition]
			.flatMap((table) => tableDdl(table, { foreignKeys: false }))
			.join("\n"),
	);
	sqlite.exec(
		"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
	);
	const binding = createD1Facade(sqlite);
	const insertTedi = sqlite.prepare(
		"INSERT INTO tedi_runtime_events(id, organization_id, tedi_id, kind, conversation_id, run_id, runtime_backend, payload, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
	);
	const insertKernel = sqlite.prepare(
		"INSERT INTO kernel_runtime_events(id, organization_id, kind, conversation_id, run_id, runtime_backend, payload, created_at) VALUES(?,?,?,?,?,?,?,?)",
	);
	const insertArtifact = sqlite.prepare(
		"INSERT INTO skill_run_artifacts(id, run_id, path, created_at) VALUES(?,?,?,?)",
	);
	return {
		binding,
		db: createDbClient(binding),
		tedi: (
			id: string,
			at: string,
			kind = "message.completed",
			runId = "run-1",
			organizationId = ORG,
		) =>
			insertTedi.run(
				id,
				organizationId,
				TEDI,
				kind,
				"conv-1",
				runId,
				"custom",
				JSON.stringify({ id }),
				at,
			),
		kernel: (id: string, at: string) =>
			insertKernel.run(
				id,
				ORG,
				"message.completed",
				"conv-1",
				"run-1",
				"custom",
				JSON.stringify({ id }),
				at,
			),
		artifact: (id: string, path: string, at: string) =>
			insertArtifact.run(id, "run-1", path, at),
	};
}

async function postgresMain() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db.insert(organizations).values([
		{ id: ORG, name: "Lighthouse", slug: "lighthouse" },
		{ id: OTHER_ORG, name: "Other", slug: "other" },
	]);
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: TEDI,
		organizationId: ORG,
		name: "Ada",
		slug: "ada",
	});
	return { db, view: postgresClientView(db) };
}

function tediEvent(
	id: string,
	createdAt: string,
	kind = "message.completed",
	runId = "run-1",
	organizationId = ORG,
) {
	return {
		id,
		organizationId,
		tediId: TEDI,
		kind: kind as (typeof pgTediRuntimeEvents.$inferInsert)["kind"],
		conversationId: "conv-1",
		runId,
		runtimeBackend: "custom" as const,
		payload: { id },
		createdAt,
	};
}

/** Older rows in D1, newer rows in Postgres, one overlap. */
async function split() {
	const main = await postgresMain();
	const logs = store();
	await main.db.insert(skillEntries).values({
		id: "skill-1",
		organizationId: ORG,
		title: "Example skill",
		slug: "example",
		content: "Example procedure",
		lifecycleState: "active",
	});
	await main.db.insert(skillRuns).values({
		id: "run-1",
		organizationId: ORG,
		skillId: "skill-1",
		tediId: TEDI,
		workflowInstanceId: "run-1",
		skillRevision: 1,
		runtimeEnvironment: "development",
	});
	logs.tedi("e1", "2026-09-01T00:00:00.000Z");
	logs.tedi("e2", "2026-09-02T00:00:00.000Z");
	logs.tedi("e3", "2026-09-03T00:00:00.000Z"); // mid-move: in both stores
	await main.db
		.insert(pgTediRuntimeEvents)
		.values([
			tediEvent("e3", "2026-09-03T00:00:00.000Z"),
			tediEvent("e4", "2026-10-01T00:00:00.000Z"),
			tediEvent("e5", "2026-10-02T00:00:00.000Z"),
		]);
	logs.kernel("k1", "2026-09-01T00:00:00.000Z");
	logs.kernel("k2", "2026-09-02T00:00:00.000Z");
	await main.db.insert(pgKernelRuntimeEvents).values({
		id: "k3",
		organizationId: ORG,
		kind: "message.completed",
		conversationId: "conv-1",
		runId: "run-1",
		payload: { id: "k3" },
		createdAt: "2026-10-01T00:00:00.000Z",
	});
	logs.artifact("a1", "old.json", "2026-09-01T00:00:00.000Z");
	await main.db.insert(pgSkillRunArtifacts).values({
		id: "a2",
		runId: "run-1",
		path: "new.json",
		createdAt: "2026-10-01T00:00:00.000Z",
	});
	return { main, logs };
}

describe("merged runtime event reads", () => {
	it.each([
		["start", listTediRuntimeEventsForRouter],
		["terminal", listTediRuntimeEvents],
	] as const)(
		"skips the %s query when partition discovery outlives its caller",
		async (_kind, read) => {
			const main = store();
			const logs = store();
			configureLogStore(main.db, { LOGS_DB_1: logs.binding }, [], main.db);
			const controller = new AbortController();
			const timeout = new Error("Wake timed out");
			const prepare = logs.binding.prepare.bind(logs.binding);
			vi.spyOn(logs.binding, "prepare").mockImplementation((query) => {
				const statement = prepare(query);
				if (query.includes('from "log_partition"')) {
					const raw = statement.raw.bind(statement);
					vi.spyOn(statement, "raw").mockImplementation(async () => {
						const rows = await raw();
						controller.abort(timeout);
						return rows;
					});
				}
				return statement;
			});
			const mainPrepare = vi.spyOn(main.binding, "prepare");
			await expect(
				read(main.db, {
					...scope,
					since: "2026-09-01T00:00:00.000Z",
					signal: controller.signal,
				}),
			).rejects.toBe(timeout);
			expect(mainPrepare).not.toHaveBeenCalled();
		},
	);

	it("pages runtime events across main, active and rotated stores without duplicates", async () => {
		const { main, logs } = await split();
		const active = store();
		active.tedi("e5", "2026-10-02T00:00:00.000Z");
		active.tedi("e6", "2026-10-03T00:00:00.000Z");
		configureLogStore(
			main.db,
			{ LOGS_DB: active.binding, LOGS_DB_3: logs.binding },
			[],
			main.view,
		);

		const page = await listTediRuntimeEvents(main.db, {
			...scope,
			order: "desc",
			limit: 4,
			offset: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["e5", "e4", "e3", "e2"]);
		const kernel = await listKernelRuntimeEvents(main.db, {
			organizationId: ORG,
			conversationId: "conv-1",
			order: "asc",
			limit: 2,
			offset: 1,
		});
		expect(kernel.map((row) => row.id)).toEqual(["k2", "k3"]);
	});

	it("reads a young chat from the main store only and an old chat from every store", async () => {
		const { main, logs } = await split();
		configureLogStore(main.db, { LOGS_DB: logs.binding }, [], main.view);
		const now = new Date().toISOString();
		await main.db.insert(pgKernelRuntimeRuns).values([
			{
				id: "run-1",
				organizationId: ORG,
				conversationId: "conv-1",
				status: "completed",
				createdAt: "2026-09-01T00:00:00.000Z",
			},
			{
				id: "run-young",
				organizationId: ORG,
				conversationId: "conv-young",
				status: "completed",
				createdAt: now,
			},
		]);
		await main.db.insert(pgKernelRuntimeEvents).values({
			id: "k-young",
			organizationId: ORG,
			kind: "message.completed",
			conversationId: "conv-young",
			runId: "run-young",
			payload: { id: "k-young" },
			createdAt: now,
		});
		const read = async (conversationId: string) => {
			const input = { organizationId: ORG, conversationId };
			const mainOnly = await kernelConversationStartedInKeepWindow(
				main.db,
				input,
			);
			const logsRead = vi.spyOn(logs.binding, "prepare");
			const bounded = await listKernelRuntimeEvents(main.db, {
				...input,
				mainOnly,
				order: "desc",
				limit: 12,
			});
			const askedLogs = logsRead.mock.calls.length > 0;
			logsRead.mockRestore();
			const full = await listKernelRuntimeEvents(main.db, {
				...input,
				order: "desc",
				limit: 12,
			});
			return { mainOnly, askedLogs, bounded, full };
		};

		const young = await read("conv-young");
		expect(young.mainOnly).toBe(true);
		expect(young.askedLogs).toBe(false);
		expect(young.bounded.map((row) => row.id)).toEqual(["k-young"]);
		expect(young.bounded).toEqual(young.full);

		const old = await read("conv-1");
		expect(old.mainOnly).toBe(false);
		expect(old.bounded.map((row) => row.id)).toEqual(["k3", "k2", "k1"]);
		expect(old.bounded).toEqual(old.full);
	});

	it("stops at the main store when it alone fills a newest-first page with recent rows", async () => {
		const { main, logs } = await split();
		configureLogStore(main.db, { LOGS_DB: logs.binding }, [], main.view);
		const recent = (minutesAgo: number) =>
			new Date(Date.now() - minutesAgo * 60_000).toISOString();
		await main.db.insert(pgKernelRuntimeEvents).values(
			["k4", "k5"].map((id, index) => ({
				id,
				organizationId: ORG,
				kind: "message.completed" as const,
				conversationId: "conv-1",
				runId: "run-1",
				payload: { id },
				createdAt: recent(2 - index),
			})),
		);
		const input = {
			organizationId: ORG,
			conversationId: "conv-1",
			order: "desc" as const,
			recentPageFromMain: true,
		};
		const logsRead = vi.spyOn(logs.binding, "prepare");

		// Two recent rows fill a page of two: the logs store is not asked.
		const page = await listKernelRuntimeEvents(main.db, { ...input, limit: 2 });
		expect(page.map((row) => row.id)).toEqual(["k5", "k4"]);
		expect(logsRead).not.toHaveBeenCalled();

		// A page of three reaches k3, which is older than the keep window, so
		// every store is read; a page of five needs the moved rows.
		const three = await listKernelRuntimeEvents(main.db, {
			...input,
			limit: 3,
		});
		expect(three.map((row) => row.id)).toEqual(["k5", "k4", "k3"]);
		expect(logsRead).toHaveBeenCalled();
		const five = await listKernelRuntimeEvents(main.db, { ...input, limit: 5 });
		expect(five.map((row) => row.id)).toEqual(["k5", "k4", "k3", "k2", "k1"]);
	});

	it("fills a tedi archive page with matching events before the requested cursor", async () => {
		const main = await postgresMain();
		const createdAt = "2026-09-01T00:00:00.000Z";
		const match = {
			createdAt,
			tediId: TEDI,
			conversationId: "conv-1",
			runId: "run-1",
			kind: "message.completed",
		};
		configureLogStore(
			main.db,
			{},
			[
				archiveSource(async <T>({ cursor }: LogArchiveReadRequest) => {
					switch (cursor) {
						case `${createdAt}\u0000z`:
							return {
								rows: [
									{ ...match, id: "e", tediId: "other-tedi" },
									{ ...match, id: "d", runId: "other-run" },
								] as T[],
								nextCursor: "older",
								hasMore: true,
							};
						case "older":
							return {
								rows: [
									{ ...match, id: "c" },
									{ ...match, id: "b", kind: "run.started" },
									{ ...match, id: "a" },
								] as T[],
								hasMore: false,
							};
						default:
							return { rows: [], hasMore: false };
					}
				}),
			],
			main.view,
		);
		const rows = await listTediRuntimeEventsForRouter(main.db, {
			...scope,
			conversationId: "conv-1",
			runIds: ["run-1"],
			kinds: ["message.completed"],
			before: { createdAt, id: "z" },
			since: createdAt,
			order: "desc",
			limit: 2,
		});
		expect(rows.map((row) => row.id)).toEqual(["c", "a"]);
	});

	it("applies the kernel offset after filtering and finds an archived event by id", async () => {
		const main = await postgresMain();
		const match = { createdAt: "2026-09-01T00:00:00.000Z", runId: "run-1" };
		const archived = [
			{ ...match, id: "a", runId: "other-run" },
			{ ...match, id: "b" },
			{ ...match, id: "c", runId: "other-run" },
			{ ...match, id: "d" },
		];
		configureLogStore(
			main.db,
			{},
			[
				archiveSource(async <T>({ cursor, limit }: LogArchiveReadRequest) => {
					const start = cursor ? Number(cursor) : 0;
					const end = start + limit;
					return {
						rows: archived.slice(start, end) as T[],
						nextCursor: String(end),
						hasMore: end < archived.length,
					};
				}),
			],
			main.view,
		);
		const input = { organizationId: ORG, order: "asc" as const, limit: 1 };
		const page = await listKernelRuntimeEvents(main.db, {
			...input,
			runId: "run-1",
			offset: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["d"]);
		const byId = await listKernelRuntimeEvents(main.db, { ...input, id: "d" });
		expect(byId.map((row) => row.id)).toEqual(["d"]);
	});

	it("bounds both standalone and merged event reads and the archive request", async () => {
		const main = await postgresMain();
		await main.db
			.insert(pgTediRuntimeEvents)
			.values(
				Array.from({ length: 1_001 }, (_, index) =>
					tediEvent(`main-${index}`, "2026-10-01T00:00:00.000Z"),
				),
			);
		expect(await listTediRuntimeEventsForRouter(main.db, scope)).toHaveLength(
			500,
		);
		const input = { ...scope, order: "asc" as const, limit: 1_001 };
		expect(await listTediRuntimeEventsForRouter(main.db, input)).toHaveLength(
			1_000,
		);

		const logs = store();
		logs.tedi("archived-event", "2026-09-01T00:00:00.000Z");
		const readPage = vi.fn(async () => ({ rows: [], hasMore: false }));
		configureLogStore(
			main.db,
			{ LOGS_DB: logs.binding },
			[archiveSource(readPage)],
			main.view,
		);
		const page = await listTediRuntimeEventsForRouter(main.db, input);
		expect(page).toHaveLength(1_000);
		expect(page[0]?.id).toBe("archived-event");
		expect(readPage).toHaveBeenCalledWith(
			expect.objectContaining({ limit: 1_000 }),
		);
	});

	it("applies the same cursor in both stores", async () => {
		const { main, logs } = await split();
		configureLogStore(main.db, { LOGS_DB: logs.binding }, [], main.view);
		const before = await listTediRuntimeEventsForRouter(main.db, {
			...scope,
			runId: "run-1",
			order: "desc",
			limit: 2,
			before: { createdAt: "2026-10-01T00:00:00.000Z", id: "e4" },
		});
		expect(before.map((row) => row.id)).toEqual(["e3", "e2"]);
		const transcript = await listTediConversationTranscriptRows(main.db, {
			...scope,
			conversationId: "conv-1",
			before: "2026-09-03T00:00:00.000Z",
			limit: 5,
		});
		expect(transcript.map((row) => row.id)).toEqual(["e2", "e1"]);
	});

	it("pages tied transcript rows across stores in the SQL cursor order", async () => {
		const main = await postgresMain();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding }, [], main.view);
		const createdAt = "2026-09-03T00:00:00.000Z";
		await main.db.insert(pgTediRuntimeEvents).values(tediEvent("a", createdAt));
		logs.tedi("B", createdAt);
		const input = {
			...scope,
			conversationId: "conv-1",
			limit: 1,
		};
		const first = await listTediConversationTranscriptRows(main.db, input);
		expect(first.map(({ id }) => id)).toEqual(["a"]);
		const second = await listTediConversationTranscriptRows(main.db, {
			...input,
			before: first[0]!,
		});
		expect(second.map(({ id }) => id)).toEqual(["B"]);
	});

	it("finds a tedi event past the first archive page only within its tenant and tedi scope", async () => {
		const main = store();
		const archived = { id: "old", tediId: TEDI };
		configureLogStore(
			main.db,
			{},
			[
				archiveSource(async <T>({ ownerId, cursor }: LogArchiveReadRequest) => {
					if (ownerId !== ORG) return { rows: [], hasMore: false };
					return cursor === "older"
						? { rows: [archived] as T[], hasMore: false }
						: {
								rows: [{ id: "new", tediId: TEDI }] as T[],
								hasMore: true,
								nextCursor: "older",
							};
				}),
			],
			main.db,
		);
		const read = (eventScope: typeof scope) =>
			getTediRuntimeEventById(main.db, eventScope, archived.id);
		expect(await read(scope)).toEqual(archived);
		expect(await read({ ...scope, tediId: "tedi-other" })).toBeNull();
		expect(await read({ ...scope, organizationId: "org-other" })).toBeNull();
	});

	it("finds rotated events and artifacts by key and includes rotated artifacts in pagination", async () => {
		const { main, logs } = await split();
		configureLogStore(main.db, { LOGS_DB_3: logs.binding }, [], main.view);
		expect((await getTediRuntimeEventById(main.db, scope, "e1"))?.id).toBe(
			"e1",
		);
		expect((await getKernelRuntimeEventById(main.db, scope, "k1"))?.id).toBe(
			"k1",
		);
		expect(
			(await getRunArtifact(main.db, scope, "run-1", "old.json"))?.id,
		).toBe("a1");
		const page = await listRunArtifactsPage(main.db, scope, "run-1", {
			limit: 1,
			offset: 1,
		});
		expect(page.map((row) => row.path)).toEqual(["new.json"]);
		using prepare = vi.spyOn(logs.binding, "prepare");
		await expect(
			getRunArtifact(
				main.db,
				{ organizationId: OTHER_ORG },
				"run-1",
				"old.json",
			),
		).resolves.toBeNull();
		expect(prepare).not.toHaveBeenCalled();
	});

	it("isolates delegated run evidence by tenant in both stores", async () => {
		const main = await postgresMain();
		const logs = store();
		const child = `${TEDI}:mcp:child-run`;
		logs.tedi("started", "2026-11-04T13:00:00.000Z", "run.started", child);
		await main.db
			.insert(pgTediRuntimeEvents)
			.values([
				tediEvent("failed", "2026-11-04T14:00:00.000Z", "run.failed", child),
				tediEvent(
					"message",
					"2026-11-04T14:00:00.000Z",
					"message.completed",
					child,
				),
				tediEvent(
					"other-current",
					"2026-11-04T14:00:00.000Z",
					"run.completed",
					child,
					OTHER_ORG,
				),
			]);
		logs.tedi(
			"other-retained",
			"2026-11-04T13:00:00.000Z",
			"run.completed",
			child,
			OTHER_ORG,
		);
		configureLogStore(main.db, { LOGS_DB: logs.binding }, [], main.view);
		const input = { ...scope, runIds: [child], order: "desc" as const };
		const evidence = await listTediRuntimeEvents(main.db, input);
		expect(evidence.map((row) => row.id)).toEqual([
			"message",
			"failed",
			"started",
		]);
		const terminal = await listTediRuntimeEvents(main.db, {
			...input,
			kinds: ["run.completed", "run.failed", "run.canceled"],
			limit: 1,
		});
		expect(terminal.map((row) => row.id)).toEqual(["failed"]);
	});

	it("keeps the Postgres main store when a job configures the scope client again", async () => {
		const pg = await createMigratedPostgres();
		try {
			await pg.engine.exec("SET session_replication_role = replica");
			await pg.db.run(
				sql`INSERT INTO tedi_runtime_events(id, organization_id, tedi_id, kind, runtime_backend, created_at) VALUES ('new', ${ORG}, ${TEDI}, 'message.completed', 'custom', '2026-10-02T00:00:00.000Z')`,
			);
			const logs = store();
			logs.tedi("old", "2026-10-01T00:00:00.000Z");
			// withCoreStore registers the scope client; work maintenance then
			// configured it again with only the bindings.
			configureLogStore(
				pg.db,
				{ LOGS_DB: logs.binding },
				[],
				postgresClientView(pg.db),
			);
			configureLogStore(pg.db, { LOGS_DB: logs.binding });
			const rows = await listTediRuntimeEventsForRouter(pg.db, {
				organizationId: ORG,
				tediId: TEDI,
				kinds: ["message.received", "message.completed"],
				since: "2026-09-30T00:00:00.000Z",
				order: "desc",
				limit: 80,
			});
			expect(rows.map((row) => row.id)).toEqual(["new", "old"]);
			const now = new Date().toISOString();
			await pg.db.run(
				sql`INSERT INTO tedi_runtime_events(id, organization_id, tedi_id, run_id, kind, runtime_backend, created_at) VALUES ('recent', ${ORG}, ${TEDI}, 'run-recent', 'message.completed', 'custom', ${now})`,
			);
			const prepare = vi.spyOn(logs.binding, "prepare");
			const recent = await listTediRuntimeEventsForRouter(pg.db, {
				...scope,
				runId: "run-recent",
				kind: "message.completed",
				since: now.slice(0, 10),
				order: "desc",
			});
			expect(recent.map((row) => row.id)).toEqual(["recent"]);
			// Commitment wakes read a recent window by conversation, not run.
			const recentSessionStart = await listTediRuntimeEventsForRouter(pg.db, {
				...scope,
				kind: "message.completed",
				since: now.slice(0, 10),
				order: "desc",
				limit: 1,
			});
			expect(recentSessionStart.map((row) => row.id)).toEqual(["recent"]);
			expect((await getTediRuntimeEventById(pg.db, scope, "recent"))?.id).toBe(
				"recent",
			);
			expect(prepare).not.toHaveBeenCalled();
			// Write-time duplicate checks bound their lookups to a recent window,
			// so the usual miss stays on the primary too.
			expect(
				await getTediRuntimeEventById(pg.db, scope, "missing", {
					since: now.slice(0, 10),
				}),
			).toBeNull();
			expect(
				await listTediRuntimeEvents(pg.db, {
					...scope,
					runId: "run-missing",
					kinds: ["run.completed", "run.failed", "run.canceled"],
					since: now.slice(0, 10),
					limit: 1,
				}),
			).toEqual([]);
			expect(prepare).not.toHaveBeenCalled();
			expect((await getTediRuntimeEventById(pg.db, scope, "old"))?.id).toBe(
				"old",
			);
			prepare.mockClear();

			// A duplicate check has no `since` bound. A recent match needs no
			// historical I/O, but a primary miss can still find a retained row.
			const lookup = {
				...scope,
				runId: "run-recent",
				kind: "message.completed",
				order: "desc",
				limit: 1,
			} as const;
			expect(
				(await listTediRuntimeEventsForRouter(pg.db, lookup)).map(
					(row) => row.id,
				),
			).toEqual(["recent"]);
			expect(prepare).not.toHaveBeenCalled();
			expect(
				(
					await listTediRuntimeEventsForRouter(pg.db, {
						...lookup,
						runId: "run-1",
					})
				).map((row) => row.id),
			).toEqual(["old"]);
		} finally {
			await pg.close();
		}
	}, 60_000);
});
