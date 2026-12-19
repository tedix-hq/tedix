import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { tenantStoreMigrations } from "../tenant-store/migrations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { getMigratedSqliteTemplate } from "../test/migrated-sqlite-template";
import { getGraphProjectionCanonicalManagedCounts } from "./graph-projection-health";

const WORK_AND_FACT_MIGRATION =
	"20261117143707_maintained_work_and_fact_org_totals";
const AT = "2026-11-17T12:00:00.000Z";

// Prepare the unchanged historical prefix outside the timed backfill tests.
getMigratedSqliteTemplate({ beforeMigration: WORK_AND_FACT_MIGRATION });

const workItem = (id: string, org: string, disposition = "accepted") =>
	`INSERT INTO work_items (id, org_id, title, disposition, admission_spec_revision, created_at, updated_at) VALUES ('${id}', '${org}', 'Example ${id}', '${disposition}', 'spec-example', '${AT}', '${AT}');`;
const fact = (id: string, org: string) =>
	`INSERT INTO memory_facts (id, organization_id, content, fact_type) VALUES ('${id}', '${org}', 'Example ${id}', 'technical');`;
const edge = (id: string, source: string, target: string) =>
	`INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type) VALUES ('${id}', '${source}', '${target}', 'related_to');`;

const workAndFacts = `INSERT INTO organizations (id, name, slug) VALUES
		('org-a', 'Orchard', 'orchard'), ('org-b', 'Forest', 'forest'), ('org-empty', 'Meadow', 'meadow');
	${workItem("a-1", "org-a")}${workItem("a-2", "org-a", "completed")}${workItem("a-3", "org-a", "proposed")}
	${workItem("b-1", "org-b")}
	${fact("fa-1", "org-a")}${fact("fa-2", "org-a")}
	${fact("fb-1", "org-b")}${fact("fb-2", "org-b")}${fact("fb-3", "org-b")}`;
const edges =
	edge("e1", "fa-1", "fa-2") +
	edge("e2", "fb-1", "fb-2") +
	edge("e3", "fb-2", "fb-3");

function fixture() {
	const sqlite = createMigratedSqlite({
		transformMigration(sql, name) {
			if (name === WORK_AND_FACT_MIGRATION) return `${workAndFacts}\n${sql}`;
			if (name.endsWith("_memory_edge_org_totals")) return `${edges}\n${sql}`;
			return sql;
		},
	});
	const statements: string[] = [];
	const db = createDbClient(
		createD1Facade(sqlite, {
			onPrepare: (query) => void statements.push(query),
		}),
	);
	return { sqlite, db, statements };
}

async function expectTotals(
	readTotal: (org: string) => Promise<number>,
	expected: Record<string, number>,
) {
	for (const [org, total] of Object.entries(expected)) {
		expect(await readTotal(org), org).toBe(total);
	}
}

const stored = (sqlite: DatabaseSync, table: string, column: string) =>
	Object.fromEntries(
		sqlite
			.prepare(`SELECT ${column} AS org, total FROM ${table}`)
			.all()
			.map(({ org, total }) => [String(org), Number(total)]),
	);

const explain = (sqlite: DatabaseSync, query: string) =>
	sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
		.map((row) => String(row.detail));

describe("maintained Work Item totals", () => {
	it("backfills existing Work and tracks inserts, moves and deletes", async () => {
		const { sqlite, db } = fixture();
		const total = async (orgId: string) =>
			(await listWorkItemsPage(db, { orgId, limit: 1 })).total;
		// An organization without Work has no backfilled row.
		expect(stored(sqlite, "work_item_org_counts", "org_id")).toEqual({
			"org-a": 3,
			"org-b": 1,
		});
		await expectTotals(total, { "org-empty": 0, "org-unknown": 0 });

		sqlite.exec(workItem("a-4", "org-a") + workItem("e-1", "org-empty"));
		sqlite.exec(workItem("a-4", "org-a").replace("INSERT", "INSERT OR IGNORE"));
		sqlite.exec(
			"UPDATE work_items SET disposition = 'completed' WHERE id = 'a-1'",
		);
		await expectTotals(total, { "org-a": 4, "org-empty": 1 });

		sqlite.exec("UPDATE work_items SET org_id = 'org-b' WHERE id = 'a-4'");
		await expectTotals(total, { "org-a": 3, "org-b": 2 });

		sqlite.exec("DELETE FROM work_items WHERE id IN ('a-2', 'e-1')");
		await expectTotals(total, { "org-a": 2, "org-empty": 0 });

		sqlite.exec("DELETE FROM organizations WHERE id = 'org-b'");
		expect(stored(sqlite, "work_item_org_counts", "org_id")).toEqual({
			"org-a": 2,
			"org-empty": 0,
		});
	});

	it("returns the page and its exact total in one D1 statement", async () => {
		const { sqlite, db, statements } = fixture();
		const options = { orgId: "org-a", limit: 1 };
		expect((await listWorkItemsPage(db, options)).total).toBe(3);
		expect(statements).toHaveLength(1);
		expect(explain(sqlite, statements[0]!)).toEqual(
			expect.arrayContaining([
				expect.stringMatching(
					/^SEARCH work_item_org_counts USING (?:COVERING )?INDEX .* \(org_id=\?\)$/,
				),
			]),
		);

		const filtered = { ...options, excludeDisposition: "completed" } as const;
		statements.length = 0;
		expect((await listWorkItemsPage(db, filtered)).total).toBe(2);
		expect(statements).toHaveLength(1);

		expect(await listWorkItemsPage(db, { ...filtered, offset: 5 })).toEqual({
			data: [],
			total: 2,
		});
	});
});

describe("maintained memory totals", () => {
	it("backfills facts and tracks inserts, archives and deletes", async () => {
		const { sqlite, db, statements } = fixture();
		const total = async (org: string) =>
			(await getGraphProjectionCanonicalManagedCounts(db, org)).facts;
		await expectTotals(total, { "org-a": 2, "org-b": 3, "org-empty": 0 });

		// Keep the single-row lookup that replaces counting an organization's facts.
		const plan = statements.flatMap((query) => explain(sqlite, query));
		expect(plan).toEqual(
			expect.arrayContaining([
				expect.stringMatching(
					/^SEARCH memory_fact_org_counts USING (?:COVERING )?INDEX .* \(organization_id=\?\)$/,
				),
			]),
		);
		expect(
			plan.some((step) => /^(?:SCAN|SEARCH) memory_facts\b/.test(step)),
		).toBe(false);

		sqlite.exec(fact("fa-3", "org-a") + fact("fe-1", "org-empty"));
		sqlite.exec(fact("fa-3", "org-a").replace("INSERT", "INSERT OR IGNORE"));
		sqlite.exec(
			"UPDATE memory_facts SET content = 'Changed', archived_at = '2026-11-17' WHERE id = 'fa-1'",
		);
		await expectTotals(total, { "org-a": 3, "org-empty": 1 });

		sqlite.exec("DELETE FROM memory_facts WHERE id IN ('fb-1', 'fe-1')");
		await expectTotals(total, { "org-b": 2, "org-empty": 0 });

		sqlite.exec("DELETE FROM organizations WHERE id = 'org-b'");
		expect(stored(sqlite, "memory_fact_org_counts", "organization_id")).toEqual(
			{ "org-a": 3, "org-empty": 0 },
		);
	});

	it("backfills edges and tracks inserts, deletes, fact cascades and repointing", async () => {
		const { sqlite, db } = fixture();
		const total = async (org: string) =>
			(await getGraphProjectionCanonicalManagedCounts(db, org)).edges;
		await expectTotals(total, { "org-a": 1, "org-b": 2, "org-empty": 0 });

		sqlite.exec(fact("fa-3", "org-a"));
		sqlite.exec(edge("e5", "fa-3", "fa-1") + edge("e6", "fa-3", "fa-3"));
		await expectTotals(total, { "org-a": 3 });

		sqlite.exec("DELETE FROM memory_edges WHERE id = 'e1'");
		await expectTotals(total, { "org-a": 2 });

		// Cascading a fact delete counts a self-edge only once.
		sqlite.exec("DELETE FROM memory_facts WHERE id IN ('fa-3', 'fb-2')");
		await expectTotals(total, { "org-a": 0, "org-b": 0 });

		sqlite.exec(edge("e8", "fa-1", "fa-2") + edge("e9", "fb-1", "fb-3"));
		sqlite.exec(
			"UPDATE memory_edges SET source_fact_id = 'fb-3', target_fact_id = 'fb-1' WHERE id = 'e8'",
		);
		await expectTotals(total, { "org-a": 0, "org-b": 2 });

		sqlite.exec("DELETE FROM organizations WHERE id = 'org-b'");
		expect(stored(sqlite, "memory_edge_org_counts", "organization_id")).toEqual(
			{ "org-a": 0 },
		);
	});

	it("also backfills and maintains facts in a workspace store", () => {
		using store = new DatabaseSync(":memory:");
		store.exec("PRAGMA foreign_keys=ON");
		for (const [name, sql] of Object.entries(tenantStoreMigrations)) {
			if (name.endsWith("_memory_fact_org_totals")) {
				store.exec(
					"INSERT INTO memory_store_identity VALUES (1,'org-a','organization','org-a','2026-11-08')",
				);
				store.exec(fact("fa-1", "org-a") + fact("fa-2", "org-a"));
			}
			store.exec(sql);
		}
		const total = () =>
			stored(store, "memory_fact_org_counts", "organization_id");
		expect(total()).toEqual({ "org-a": 2 });
		store.exec(fact("fa-3", "org-a"));
		expect(total()).toEqual({ "org-a": 3 });
		store.exec("DELETE FROM memory_facts WHERE id IN ('fa-1', 'fa-2')");
		expect(total()).toEqual({ "org-a": 1 });
	});
});
