import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { postgresClientView } from "../core-store/client";
import { configureLogStore } from "../log-stores";
import { LOGS_DB_TABLES } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import { tableDdl } from "../test/schema-ddl";
import { withholdQuotingEvents } from "./billing-figure-withholding";
import {
	listLogStoreNames,
	type QuotingEvents,
	readBillingFigureLogs,
	readBillingFigureStores,
} from "./billing-figure-stores-report";

it("counts rows that name a billing tool in core and logs tables", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	await pg.db.run(sql`SET session_replication_role = replica`);
	const now = new Date();
	const created = now.toISOString();
	const event = (id: string, payload: object) =>
		pg.db.run(sql`INSERT INTO tedi_runtime_events
			(id, organization_id, tedi_id, kind, run_id, payload, runtime_backend, created_at)
			VALUES (${id}, 'org_a', 'tedi_a', 'tool.completed', 'run_a',
				${JSON.stringify(payload)}::jsonb, 'tedi-runtime', ${created})`);
	await event("figure", { name: "tedix__get_billing_overview", result: "42%" });
	await event("quote", { result: "get_org_usage: 42% used" });
	await event("named", { name: "get_billing_overview" });
	await event("other", { name: "list_projects", result: "42%" });

	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		LOGS_DB_TABLES.flatMap((table) =>
			tableDdl(table, { foreignKeys: false }),
		).join("\n"),
	);
	sqlite.exec(`INSERT INTO log_partition (id, state, from_ts, to_ts, created_at)
		VALUES ('2026-01-01', 'sealed', '2026-01-01', '2026-01-03', '2026-01-01')`);
	const insert = sqlite.prepare(`INSERT INTO tedi_runtime_events
		(id, organization_id, tedi_id, kind, run_id, payload, runtime_backend, created_at)
		VALUES (?, 'org_a', 'tedi_a', 'tool.started', 'run_b', ?, 'tedi-runtime', '2026-01-02 10:00:00')`);
	insert.run("moved", '{"arguments":{"code":"billing.get_org_usage()"}}');
	insert.run("unrelated", '{"arguments":{"code":"work.list()"}}');
	const db = pg.db as unknown as DbClient;
	configureLogStore(
		db,
		{ LOGS_DB: createD1Facade(sqlite) },
		[],
		postgresClientView(db),
	);

	insert.run("quoted", '{"result":"get_org_usage returned 4177 credits"}');
	sqlite.exec(
		"UPDATE tedi_runtime_events SET conversation_id = 'chat_b' WHERE id = 'quoted'",
	);

	const rows = [];
	const chats = [];
	let cursor: string | undefined;
	do {
		const page = await readBillingFigureStores(db, {
			deadline: Date.now() + 15_000,
			cursor,
		});
		rows.push(...page.rows);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	expect(listLogStoreNames(db)).toEqual(["LOGS_DB"]);
	const found: QuotingEvents[] = [];
	const clean = async (events: QuotingEvents) => {
		found.push(events);
		await withholdQuotingEvents(db, "LOGS_DB", events.table, events.ids, now);
	};
	const readLogs = (
		cursor?: string,
		cleaned: (events: QuotingEvents) => Promise<void> = clean,
	) =>
		readBillingFigureLogs(
			db,
			"LOGS_DB",
			{ deadline: Date.now() + 15_000, cursor },
			cleaned,
		);
	const scan = (size: number) =>
		readLogs(`kernel_runtime_events|0|${size}`, async () => {});
	await expect(scan(-1)).rejects.toThrow(
		"Invalid billing figure report cursor",
	);
	const empty = await scan(32000);
	sqlite.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2001)
		INSERT INTO kernel_runtime_events(rowid,id,organization_id,conversation_id,kind,delta,created_at)
		SELECT i, 'event-' || i, 'org_a', 'chat_a', 'message.delta',
			CASE WHEN i IN (2000,2001) THEN 'get_org_usage' ELSE 'other' END, '2026-01-02' FROM n`);
	const bounded = await scan(32000);
	expect(bounded.read).toBe(empty.read + 2);
	expect(
		bounded.rows.find((row) => row.table === "kernel_runtime_events")?.rows,
	).toBe(2);
	// One row at a time at first, so the pages have to join without a gap.
	found.length = 0;
	const logs = await readLogs("tedi_runtime_events|0|1");
	expect(logs.nextCursor).toBeNull();
	rows.push(...logs.rows);
	chats.push(...logs.chats);
	expect(rows.filter((row) => row.rows !== 0)).toEqual([
		expect.objectContaining({
			store: "core",
			table: "tedi_runtime_events",
			kind: "tool.completed",
			rows: 3,
			withFigure: 2,
			quoting: 1,
			called: 0,
			runs: 1,
		}),
		expect.objectContaining({
			store: "LOGS_DB",
			table: "tedi_runtime_events",
			rows: 2,
			quoting: 1,
		}),
	]);
	expect(chats).toEqual([{ tediId: "tedi_a", conversationId: "chat_b" }]);
	expect(rows).toContainEqual(
		expect.objectContaining({ store: "core", table: "organizations", rows: 0 }),
	);

	// What the count found is taken out by id, and the original stays.
	expect(found.splice(0)).toEqual([
		{ table: "tedi_runtime_events", ids: ["quoted"] },
	]);
	await readLogs();
	expect(found).toEqual([]);
	expect(
		sqlite
			.prepare("SELECT payload FROM tedi_runtime_events WHERE id = 'quoted'")
			.get(),
	).toEqual({
		payload: '{"result":"get_org_usage returned [see /usage]"}',
	});
	const [kept] = (await pg.db.all(
		sql`SELECT record::text AS record FROM withheld_records WHERE source = 'LOGS_DB:tedi_runtime_events'`,
	)) as Array<{ record: string }>;
	expect(kept?.record).toContain("4177 credits");

	await pg.db
		.run(sql`INSERT INTO skill_runs (id, organization_id, tedi_id, skill_id, workflow_instance_id, runtime_environment, skill_revision, started_at)
		VALUES ('run_s', 'org_a', 'tedi_a', 'skill', 'flow', 'production', 1, ${created})`);
	sqlite.exec(`INSERT INTO skill_run_artifacts (id, run_id, path, mime_type, content_inline, created_at)
		VALUES ('file', 'run_s', 'out.md', 'text/markdown', 'get_org_usage returned 4177 credits', '2026-01-02')`);
	// A database too busy to clean a row is asked again, at that row.
	const busy = await readLogs("skill_run_artifacts|0|1", async () => {
		throw new Error("Failed query", {
			cause: new Error("D1_ERROR: D1 DB is overloaded."),
		});
	});
	expect(busy).toMatchObject({
		busy: true,
		nextCursor: "skill_run_artifacts|0|1",
	});
	await readLogs(busy.nextCursor!);
	expect(found).toEqual([{ table: "skill_run_artifacts", ids: ["file"] }]);
	expect(
		sqlite
			.prepare("SELECT content_inline AS text FROM skill_run_artifacts")
			.get(),
	).toEqual({ text: "get_org_usage returned [see /usage]" });
}, 120_000);

it("paces a slow core range and resumes without reading later blocks twice", async () => {
	vi.useFakeTimers();
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const builder = new QueryBuilder();
	const starts: number[] = [];
	const times: number[] = [];
	const db = {
		all: async () => [
			{
				schema: "public",
				table: "records",
				columns: "id",
				blocks: 32,
				bytes: 24 * 1024 * 1024,
			},
		],
		select: builder.select.bind(builder),
		batch: async ([, query]: [unknown, { toSQL(): { params: unknown[] } }]) => {
			const [from] = query
				.toSQL()
				.params.filter((p) => typeof p === "string" && /^\(\d+,0\)$/.test(p));
			starts.push(Number(String(from).slice(1, -3)));
			times.push(Date.now());
			vi.advanceTimersByTime(starts.length === 1 ? 1500 : 800);
			return [[], []];
		},
	} as unknown as DbClient;
	let cursor: string | undefined = "core:public.records:0+0+8";
	for (let page = 0; cursor && page < 8; page++) {
		const result = readBillingFigureStores(db, {
			deadline: Date.now() + 9000,
			cursor,
		});
		await vi.runAllTimersAsync();
		cursor = (await result).nextCursor ?? undefined;
	}
	expect(cursor).toBeUndefined();
	expect(starts).toEqual([0, 8, 12, 16, 20, 24, 28]);
	expect(times[1]! - times[0]!).toBe(2500);
});
