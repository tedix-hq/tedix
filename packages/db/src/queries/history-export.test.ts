import { expect, it } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { LOGS_DB_TABLES } from "../schema/logs-db";
import { schemaDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	createHistoryReader,
	createPostgresHistoryReader,
	HISTORY_TABLES,
	type HistoryRow,
	postgresHistoryKey,
} from "./history-export";

const range = { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" };

it("can page raw history against the actual logs schema", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(...LOGS_DB_TABLES));
	const reader = createHistoryReader(
		async (query, params) =>
			sqlite.prepare(query).all(...params) as HistoryRow[],
	);
	for (const table of HISTORY_TABLES.filter((entry) => entry.logs)) {
		const highWater = await reader.highWater(table);
		expect(
			await reader.page(table, {
				organization: "org_example",
				...range,
				after: 0,
				highWater,
				owners: [],
			}),
		).toEqual([]);
	}
});

it("pages one organization's Postgres history within the requested range", async () => {
	const postgres = await createMigratedPostgres();
	try {
		await postgres.engine.exec(`
			SET session_replication_role = replica;
			SET TimeZone = 'America/New_York';
			INSERT INTO tedis (id, organization_id, name, slug) VALUES
				('tedi-a', 'org_a', 'A', 'a'), ('tedi-b', 'org_b', 'B', 'b');
			INSERT INTO tedi_usage_events (id, tedi_id, event_type, started_at, created_at) VALUES
				('sqlite-text', 'tedi-a', 'run', '', '2026-01-31 23:30:00'),
				('first-instant', 'tedi-a', 'run', '', '2026-01-01T00:00:00Z'),
				('offset-is-february', 'tedi-a', 'run', '', '2026-01-31T23:30:00-01:00'),
				('foreign', 'tedi-b', 'run', '', '2026-01-02 00:00:00');
			INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, metadata, timestamp) VALUES
				('audit-a', 'org_a', 'u', 'user', 'x', 'y', '{"n": 1.0}', '2026-01-02T00:00:00.123456Z'),
				('audit-end', 'org_a', 'u', 'user', 'x', 'y', NULL, '2026-02-01T00:00:00Z'),
				('audit-b', 'org_b', 'u', 'user', 'x', 'y', NULL, '2026-01-02T00:00:00Z');
			INSERT INTO audit_metadata_refs (organization_id, ref, kind, value) VALUES
				('org_a', 'r1', 'k', 'a'), ('org_b', 'r1', 'k', 'b');
			INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
				SELECT 'event-' || n, CASE WHEN n > 501 THEN 'org_b' ELSE 'org_a' END,
					'work', 'work.created', 'system', 'test', '2026-01-02T00:00:00.000Z'
				FROM generate_series(1, 502) AS n;`);
		const reader = createPostgresHistoryReader(
			async (query, params) =>
				(await postgres.engine.query<HistoryRow>(query, params)).rows,
		);
		expect(await reader.owners("tedis", "org_a")).toEqual(["tedi-a"]);
		expect(await reader.owners("skill_runs", "org_a")).toEqual([]);

		const collected: Record<string, HistoryRow[]> = {};
		for (const table of HISTORY_TABLES) {
			const rows: HistoryRow[] = (collected[table.table] = []);
			let after = "";
			while (true) {
				const page = await reader.page(table, {
					organization: "org_a",
					...range,
					after,
				});
				rows.push(...page);
				if (page.length < 500) break;
				after = String(page.at(-1)![postgresHistoryKey(table)]);
			}
		}
		expect(collected.tedi_usage_events!.map((row) => row.id)).toEqual([
			"first-instant",
			"sqlite-text",
		]);
		expect(collected.audit_events).toMatchObject([
			{ id: "audit-a", metadata: '{"n": 1.0}', timestamp: 1767312000.123456 },
		]);
		expect(collected.audit_metadata_refs!.map((row) => row.value)).toEqual([
			"a",
		]);
		const events = collected.work_events!;
		expect(new Set(events.map((row) => row.id)).size).toBe(501);
		expect(events).toHaveLength(501);
		expect(events.every((row) => row.org_id === "org_a")).toBe(true);
	} finally {
		await postgres.close();
	}
});
