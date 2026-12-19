/**
 * Merged reads across the main database and the logs database for the
 * runtime event and artifact tables, which the retention job's
 * `move_to_logs_db` mode spreads across both stores.
 */

import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it, vi } from "vite-plus/test";
import { configureLogStore, createDbClient } from "../client";
import { postgresClientView } from "../core-store/client";
import { skillRunArtifacts } from "../schema/cognitive";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { logPartition } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { createPGliteFacade } from "../test/pglite-facade";
import { tableDdl } from "../test/schema-ddl";
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "../utils/log-archive";
import {
	getTediRuntimeEventById,
	listTediRuntimeEventsForRouter,
} from "./tedi-runtime-events";
import { listTediConversationTranscriptRows } from "./tedi-conversations";
import {
	getKernelRuntimeEventById,
	listKernelRuntimeEvents,
} from "./kernel-runtime-events/reads";
import { listTediRuntimeEvents } from "./kernel-runtime-events/tedi-reads";
import {
	getRunArtifact,
	listRunArtifacts,
	listRunArtifactsPage,
} from "./artifact-reads";

const ORG = "org-fictional-lighthouse";
const TEDI = "tedi-ada";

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
		sqlite,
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

/** Older rows in the logs store, newer rows in the main store, one overlap. */
function split() {
	const main = store();
	const logs = store();
	main.sqlite.exec(`
		CREATE TABLE skill_runs (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL);
		CREATE TABLE os_gadget_executions (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, workspace_id TEXT NOT NULL);
	`);
	main.sqlite.prepare("INSERT INTO skill_runs VALUES ('run-1', ?)").run(ORG);
	logs.tedi("e1", "2026-09-01T00:00:00.000Z");
	logs.tedi("e2", "2026-09-02T00:00:00.000Z");
	logs.tedi("e3", "2026-09-03T00:00:00.000Z"); // mid-move: in both stores
	main.tedi("e3", "2026-09-03T00:00:00.000Z");
	main.tedi("e4", "2026-10-01T00:00:00.000Z");
	main.tedi("e5", "2026-10-02T00:00:00.000Z");
	logs.kernel("k1", "2026-09-01T00:00:00.000Z");
	logs.kernel("k2", "2026-09-02T00:00:00.000Z");
	main.kernel("k3", "2026-10-01T00:00:00.000Z");
	logs.artifact("a1", "old.json", "2026-09-01T00:00:00.000Z");
	main.artifact("a2", "new.json", "2026-10-01T00:00:00.000Z");
	configureLogStore(main.db, { LOGS_DB: logs.binding });
	return { main, logs };
}

describe("merged runtime event reads", () => {
	it.each([
		["start", listTediRuntimeEventsForRouter],
		["terminal", listTediRuntimeEvents],
	] as const)(
		"skips the %s query when partition discovery outlives its caller",
		async (_kind, read) => {
			const { main, logs } = split();
			configureLogStore(main.db, { LOGS_DB_1: logs.binding });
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
					organizationId: ORG,
					tediId: TEDI,
					since: "2026-09-01T00:00:00.000Z",
					signal: controller.signal,
				}),
			).rejects.toBe(timeout);
			expect(mainPrepare).not.toHaveBeenCalled();
		},
	);

	it("orders, offsets and limits across both stores without duplicates", async () => {
		const { main } = split();
		const all = await listTediRuntimeEvents(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			order: "asc",
		});
		expect(all.map((row) => row.id)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
		const page = await listTediRuntimeEvents(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			order: "desc",
			limit: 2,
			offset: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["e4", "e3"]);
		const kernel = await listKernelRuntimeEvents(main.db, {
			organizationId: ORG,
			conversationId: "conv-1",
			order: "asc",
			limit: 2,
			offset: 1,
		});
		expect(kernel.map((row) => row.id)).toEqual(["k2", "k3"]);
	});

	it("fills a tedi archive page with matching events before the requested cursor", async () => {
		const main = store();
		const createdAt = "2026-09-01T00:00:00.000Z";
		const match = {
			createdAt,
			tediId: TEDI,
			conversationId: "conv-1",
			runId: "run-1",
			kind: "message.completed",
		};
		const archive = {
			listPartitions: async () => [],
			receipt: async () => null,
			readPage: async <T>({ cursor }: LogArchiveReadRequest) =>
				cursor === `${createdAt}\u0000z`
					? {
							rows: [
								{ ...match, id: "e", tediId: "other-tedi" },
								{ ...match, id: "d", runId: "other-run" },
							] as T[],
							nextCursor: "next-archive-page",
							hasMore: true,
						}
					: {
							rows: [
								{ ...match, id: "c" },
								{ ...match, id: "b", kind: "run.started" },
								{ ...match, id: "a" },
							] as T[],
							hasMore: false,
						},
		};
		const readPage = vi.spyOn(archive, "readPage");
		configureLogStore(main.db, {}, [archive]);
		const rows = await listTediRuntimeEventsForRouter(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			conversationId: "conv-1",
			runIds: ["run-1"],
			kinds: ["message.completed"],
			before: { createdAt, id: "z" },
			since: createdAt,
			order: "desc",
			limit: 2,
		});
		expect(rows.map((row) => row.id)).toEqual(["c", "a"]);
		expect(readPage).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				cursor: "next-archive-page",
				ownerId: ORG,
				from: createdAt,
				to: createdAt,
				order: "desc",
			}),
		);
	});

	it("applies the kernel offset after filtering and finds an archived event by id", async () => {
		const main = store();
		const match = { createdAt: "2026-09-01T00:00:00.000Z", runId: "run-1" };
		const archived = [
			{ ...match, id: "a", runId: "other-run" },
			{ ...match, id: "b" },
			{ ...match, id: "c", runId: "other-run" },
			{ ...match, id: "d" },
		];
		configureLogStore(main.db, {}, [
			{
				listPartitions: async () => [],
				receipt: async () => null,
				async readPage<T>({ cursor, limit }: LogArchiveReadRequest) {
					const start = cursor ? Number(cursor) : 0;
					const end = start + limit;
					return {
						rows: archived.slice(start, end) as T[],
						nextCursor: String(end),
						hasMore: end < archived.length,
					};
				},
			},
		]);
		const scope = { organizationId: ORG, order: "asc" as const, limit: 1 };
		const page = await listKernelRuntimeEvents(main.db, {
			...scope,
			runId: "run-1",
			offset: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["d"]);
		const byId = await listKernelRuntimeEvents(main.db, { ...scope, id: "d" });
		expect(byId.map((row) => row.id)).toEqual(["d"]);
	});

	it.each([
		[undefined, 500],
		[1_001, 1_000],
		[2.9, 2],
		[0, 1],
		[Number.NaN, 500],
	])(
		"applies the limit %s to database and archive reads",
		async (limit, expected) => {
			const main = store();
			const logs = store();
			for (let index = 0; index < 1_001; index++) {
				main.tedi(`main-${index}`, "2026-10-01T00:00:00.000Z");
				logs.tedi(`logs-${index}`, "2026-09-01T00:00:00.000Z");
			}
			const input = { organizationId: ORG, tediId: TEDI, limit };
			expect(await listTediRuntimeEventsForRouter(main.db, input)).toHaveLength(
				expected,
			);

			const readPage = vi.fn(async () => ({ rows: [], hasMore: false }));
			configureLogStore(main.db, { LOGS_DB: logs.binding }, [
				{ readPage, listPartitions: async () => [], receipt: async () => null },
			]);
			expect(await listTediRuntimeEventsForRouter(main.db, input)).toHaveLength(
				expected,
			);
			expect(readPage).toHaveBeenCalledWith(
				expect.objectContaining({ limit: expected }),
			);
		},
	);

	it("applies the same cursor in both stores", async () => {
		const { main } = split();
		const before = await listTediRuntimeEventsForRouter(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			runId: "run-1",
			order: "desc",
			limit: 2,
			before: { createdAt: "2026-10-01T00:00:00.000Z", id: "e4" },
		});
		expect(before.map((row) => row.id)).toEqual(["e3", "e2"]);
		const transcript = await listTediConversationTranscriptRows(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			conversationId: "conv-1",
			before: "2026-09-03T00:00:00.000Z",
			limit: 5,
		});
		expect(transcript.map((row) => row.id)).toEqual(["e2", "e1"]);
	});

	it("pages tied transcript rows across stores in the SQL cursor order", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		const createdAt = "2026-09-03T00:00:00.000Z";
		main.tedi("a", createdAt);
		logs.tedi("B", createdAt);
		const input = {
			organizationId: ORG,
			tediId: TEDI,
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

	it("finds a single row in whichever store holds it", async () => {
		const { main } = split();
		expect(
			(await getTediRuntimeEventById(main.db, { organizationId: ORG }, "e1"))
				?.id,
		).toBe("e1");
		expect(
			(await getTediRuntimeEventById(main.db, { organizationId: ORG }, "e5"))
				?.id,
		).toBe("e5");
		expect(
			await getTediRuntimeEventById(
				main.db,
				{ organizationId: ORG },
				"missing",
			),
		).toBeNull();
		expect(
			(await getKernelRuntimeEventById(main.db, { organizationId: ORG }, "k1"))
				?.id,
		).toBe("k1");
		expect(
			await getKernelRuntimeEventById(
				main.db,
				{ organizationId: ORG },
				"missing",
			),
		).toBeUndefined();
	});

	it("finds a tedi event by ID beyond the newest archive page within its tedi scope", async () => {
		const main = store();
		const archived = { id: "old", tediId: TEDI };
		const readPage = vi.fn(async ({ cursor }: LogArchiveReadRequest) =>
			cursor === "older"
				? { rows: [archived], hasMore: false }
				: {
						rows: Array.from({ length: 1000 }, (_, index) => ({
							id: `new-${index}`,
							tediId: TEDI,
						})),
						hasMore: true,
						nextCursor: "older",
					},
		);
		configureLogStore(main.db, {}, [
			{
				listPartitions: async () => [],
				readPage: readPage as LogArchiveSource["readPage"],
				receipt: async () => null,
			},
		]);
		try {
			expect(
				await getTediRuntimeEventById(
					main.db,
					{ organizationId: ORG, tediId: TEDI },
					archived.id,
				),
			).toEqual(archived);
			expect(readPage).toHaveBeenLastCalledWith(
				expect.objectContaining({
					table: "tedi_runtime_events",
					ownerId: ORG,
					cursor: "older",
				}),
			);
			expect(
				await getTediRuntimeEventById(
					main.db,
					{ organizationId: ORG, tediId: "tedi-other" },
					archived.id,
				),
			).toBeNull();
		} finally {
			main.sqlite.close();
		}
	});

	it("lists a run's artifacts from both stores", async () => {
		const { main } = split();
		expect(
			(await listRunArtifacts(main.db, { organizationId: ORG }, "run-1")).map(
				(row) => row.path,
			),
		).toEqual(["old.json", "new.json"]);
		expect(
			(
				await listRunArtifactsPage(main.db, { organizationId: ORG }, "run-1", {
					limit: 1,
					offset: 1,
				})
			).map((row) => row.path),
		).toEqual(["new.json"]);
		expect(
			(
				await getRunArtifact(
					main.db,
					{ organizationId: ORG },
					"run-1",
					"old.json",
				)
			)?.id,
		).toBe("a1");
	});

	it("reads the main store only when there is no logs binding", async () => {
		const main = store();
		const logs = store();
		logs.tedi("e1", "2026-09-01T00:00:00.000Z");
		main.tedi("e2", "2026-10-01T00:00:00.000Z");
		const rows = await listTediRuntimeEvents(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			order: "asc",
		});
		expect(rows.map((row) => row.id)).toEqual(["e2"]);
	});

	it("keeps rotated runtime events and artifacts visible across multiple bindings", async () => {
		const { main, logs } = split();
		const active = store();
		active.tedi("e5", "2026-10-02T00:00:00.000Z");
		active.tedi("e6", "2026-10-03T00:00:00.000Z");
		configureLogStore(main.db, {
			LOGS_DB: active.binding,
			LOGS_DB_3: logs.binding,
		});
		const page = await listTediRuntimeEvents(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			order: "asc",
			offset: 1,
			limit: 4,
		});
		expect(page.map((row) => row.id)).toEqual(["e2", "e3", "e4", "e5"]);
		expect(
			(await getTediRuntimeEventById(main.db, { organizationId: ORG }, "e1"))
				?.id,
		).toBe("e1");
		expect(
			(await getKernelRuntimeEventById(main.db, { organizationId: ORG }, "k1"))
				?.id,
		).toBe("k1");
		expect(
			(
				await getRunArtifact(
					main.db,
					{ organizationId: ORG },
					"run-1",
					"old.json",
				)
			)?.id,
		).toBe("a1");
		expect(
			await listTediRuntimeEvents(main.db, {
				organizationId: "org-other",
				tediId: TEDI,
			}),
		).toEqual([]);
	});

	it("returns a delegated child run's events through the org-scoped run read the evidence tool uses", async () => {
		const main = store();
		const logs = store();
		const child = `${TEDI}:mcp:coding-apply-explicit-completion_auto_${TEDI}`;
		logs.tedi("c1", "2026-11-04T13:17:50.156Z", "message.received", child);
		main.tedi("c2", "2026-11-04T13:17:53.230Z", "run.started", child);
		main.tedi("c3", "2026-11-04T13:30:12.422Z", "message.completed", child);
		main.tedi("c4", "2026-11-04T13:30:12.422Z", "run.failed", child);
		main.tedi(
			"x1",
			"2026-11-04T13:20:00.000Z",
			"run.started",
			child,
			"org-other",
		);
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		// Same shape as readChildRunEvidenceRows: run ids plus organization,
		// so the organization term is the unindexed `+organization_id` form.
		const read = (organizationId: string) =>
			listTediRuntimeEvents(main.db, {
				organizationId,
				tediId: TEDI,
				runIds: [child],
				order: "desc",
				limit: 100,
			});
		const ledger = await listTediRuntimeEventsForRouter(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			runId: child,
			order: "desc",
			limit: 100,
		});
		expect((await read(ORG)).map((row) => row.id)).toEqual(
			ledger.map((row) => row.id),
		);
		expect(ledger.map((row) => row.id)).toEqual(["c4", "c3", "c2", "c1"]);
		expect((await read("org-other")).map((row) => row.id)).toEqual(["x1"]);
		const terminal = await listTediRuntimeEvents(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			runIds: [child],
			kinds: ["run.completed", "run.failed", "run.canceled"],
			order: "desc",
			limit: 1,
		});
		expect(terminal.map((row) => row.id)).toEqual(["c4"]);
	});

	it("keeps the Postgres main store when a job configures the scope client again", async () => {
		const pg = await createPGliteFacade();
		try {
			for (const migration of readMigrationFiles({
				migrationsFolder: fileURLToPath(
					new URL("../../drizzle-pg", import.meta.url),
				),
			}))
				for (const ddl of migration.sql) await pg.engine.exec(ddl);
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
		} finally {
			await pg.close();
		}
	}, 60_000);
});
