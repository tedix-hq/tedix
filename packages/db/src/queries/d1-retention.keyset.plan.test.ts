import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	D1_RETENTION_TABLES,
	d1RetentionCutoff,
	d1RetentionPolicyCutoff,
	hasD1RetentionExpiredRows,
	readD1RetentionPage,
} from "./d1-retention";
const NOW = new Date("2026-11-17T12:00:00.000Z");
const SECONDS = Math.floor(NOW.getTime() / 1000);
const audit = D1_RETENTION_TABLES.audit_events!;
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insertAudit = sqlite.prepare(
		"INSERT INTO audit_events(id, organization_id, actor_id, actor_type, action, resource_type, metadata, timestamp) VALUES(?,'fictional-lighthouse','user-ada','user','mcp.tool.execute','mcp_tool','{}',?)",
	);
	return { sqlite, insertAudit };
}
it("seeks both audit retention windows without scanning retained actions", async () => {
	const { sqlite, insertAudit } = fixture();
	insertAudit.run("retained-payment", SECONDS - 30 * 86_400);
	sqlite.exec("UPDATE audit_events SET action = 'payment.captured'");
	sqlite.exec(`ANALYZE;
			DELETE FROM sqlite_stat1;
			INSERT INTO sqlite_stat1(tbl,idx,stat) VALUES
				('audit_events','idx_audit_events_timestamp','1550000 2'),
				('audit_events','idx_audit_events_action_timestamp','1550000 50000 2');
			ANALYZE sqlite_schema;`);
	const statements: string[] = [];
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare(query) {
				statements.push(query);
			},
		}),
	);
	const cutoff = d1RetentionPolicyCutoff(audit, NOW, { keepDays: 90 });
	expect(await hasD1RetentionExpiredRows(db, audit, cutoff)).toBe(false);
	for (const query of statements) {
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(
				...Array.from(
					{ length: (query.match(/\?/g) ?? []).length },
					() => null,
				),
			)
			.map((row) => String(row.detail))
			.join("\n");
		expect(plan).toContain("UNION ALL");
		expect(plan).toContain("idx_audit_events_timestamp (timestamp<?)");
		expect(plan).toContain(
			"idx_audit_events_action_timestamp (action=? AND timestamp<?)",
		);
		expect(plan).not.toMatch(/SCAN audit_events|TEMP B-TREE/);
	}
	statements.length = 0;
	await readD1RetentionPage(db, audit, null, 10, cutoff);
	const query = statements[0]!;
	const pagePlan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(
			...Array.from({ length: (query.match(/\?/g) ?? []).length }, () => null),
		)
		.map((row) => String(row.detail))
		.join("\n");
	expect(pagePlan).toContain("idx_audit_events_timestamp");
	expect(pagePlan).toContain("idx_audit_events_action_timestamp");
	expect(pagePlan).not.toContain("SCAN audit_events");
	insertAudit.run("expired-telemetry", SECONDS - 15 * 86_400);
	expect(await hasD1RetentionExpiredRows(db, audit, cutoff)).toBe(true);
	insertAudit.run("expired-payment", SECONDS - 91 * 86_400);
	sqlite.exec(
		"UPDATE audit_events SET action = 'payment.captured' WHERE id = 'expired-payment'",
	);
	sqlite.close();
});

it("uses timestamp range indexes for bounded keyset pages on every retention table", async () => {
	const { sqlite } = fixture();
	try {
		const queries: string[] = [];
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					queries.push(query);
				},
			}),
		);
		for (const spec of Object.values(D1_RETENTION_TABLES)) {
			queries.length = 0;
			await readD1RetentionPage(
				db,
				spec,
				{ timestamp: spec.format === "text" ? "2020-01-01" : 1, id: "cursor" },
				10,
				d1RetentionCutoff(spec, NOW, 90),
			);
			const query = queries[0]!;
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(
					...Array.from(
						{ length: (query.match(/\?/g) ?? []).length },
						() => null,
					),
				)
				.map((row) => String(row.detail))
				.join("\n");
			expect(plan, spec.tableName).toMatch(
				new RegExp(`SEARCH ${spec.tableName} USING INDEX`),
			);
			expect(plan, spec.tableName).toContain(spec.timestamp.name);
			expect(plan, spec.tableName).not.toContain(`SCAN ${spec.tableName}`);
		}
	} finally {
		sqlite.close();
	}
});
