import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import { postgresClientView } from "../core-store/client";
import { configureLogStore } from "../log-stores";
import { LOGS_DB_TABLES } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPGlite } from "../test/pglite-facade";
import { tableDdl } from "../test/schema-ddl";
import { readBillingFigureStores } from "./billing-figure-stores-report";

it("counts rows that name a billing tool in core and logs tables", async () => {
	const pg = await createMigratedPGlite();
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
			now,
			cursor,
		});
		rows.push(...page.rows);
		chats.push(...page.chats);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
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
			kind: "tool.started",
			rows: 2,
			runs: 1,
			oldestDay: "2026-01-02",
		}),
	]);
	expect(rows.filter((row) => row.store === "LOGS_DB" && row.quoting)).toEqual([
		expect.objectContaining({ table: "tedi_runtime_events", quoting: 1 }),
	]);
	expect(chats).toEqual([{ tediId: "tedi_a", conversationId: "chat_b" }]);
	expect(rows).toContainEqual(
		expect.objectContaining({ store: "core", table: "organizations", rows: 0 }),
	);
}, 120_000);
