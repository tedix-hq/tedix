import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { memoryFacts } from "../../schema/memory-graph";
import { createD1Facade, type SyncSqliteDatabase } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { findCitationDependents } from "./fact-citations";

const ORG = "fictional-grove";
const migration = readFileSync(
	new URL(
		"../../../drizzle/20261022001402_memory-fact-citations/migration.sql",
		import.meta.url,
	),
	"utf8",
);
function fixture(
	onPrepare?: (query: string, sqlite: SyncSqliteDatabase) => void,
) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(schemaDdl(memoryFacts));
	sqlite.exec(migration);
	const db = createDbQueryClient(
		createD1Facade(sqlite, { maxBoundParams: 100, onPrepare }),
	);
	const add = (
		id: string,
		citations: unknown,
		orgId = ORG,
		source = "consolidation://observation",
	) => {
		sqlite
			.prepare(
				"INSERT INTO memory_facts(id,organization_id,content,fact_type,source,metadata) VALUES (?,?,'Fictional evidence','pattern',?,?)",
			)
			.run(
				id,
				orgId,
				source,
				JSON.stringify({ consolidation: { evidence: { sources: citations } } }),
			);
	};
	const links = () =>
		sqlite
			.prepare(
				"SELECT organization_id, consolidated_fact_id, cited_fact_id FROM memory_fact_citations ORDER BY consolidated_fact_id,cited_fact_id",
			)
			.all();
	return { sqlite, db, add, links };
}

describe("indexed memory fact citations", () => {
	it("atomically inserts, replaces, removes and deletes links for every metadata writer", async () => {
		const { sqlite, db, add, links } = fixture();
		add("head", [{ id: "a" }, { id: "a" }, { id: "b" }]);
		expect(links()).toHaveLength(2);
		await db.batch([
			db.update(memoryFacts).set({
				metadata: { consolidation: { evidence: { sources: [{ id: "c" }] } } },
			}),
		]);
		expect(links()).toEqual([
			{
				organization_id: ORG,
				consolidated_fact_id: "head",
				cited_fact_id: "c",
			},
		]);
		sqlite
			.prepare("UPDATE memory_facts SET organization_id=? WHERE id='head'")
			.run("fictional-other");
		expect(
			await findCitationDependents(db, { organizationId: ORG }, ["c"]),
		).toEqual([]);
		expect(
			await findCitationDependents(db, { organizationId: "fictional-other" }, [
				"c",
			]),
		).toEqual(["head"]);
		sqlite.exec("UPDATE memory_facts SET metadata='{}' WHERE id='head'");
		expect(links()).toEqual([]);
		add("history", [{ id: "a" }]);
		sqlite.exec("DELETE FROM memory_facts WHERE id='history'");
		expect(links()).toEqual([]);
	});

	it("does not roll back canonical writes for malformed citation shapes", async () => {
		const { db, add, links } = fixture();
		for (const [i, sources] of [
			null,
			"text",
			1,
			{},
			["text", 1, null, {}, { id: 4 }, { id: "valid" }],
		].entries())
			add(`shape-${i}`, sources);
		expect(links()).toEqual([
			{
				organization_id: ORG,
				consolidated_fact_id: "shape-4",
				cited_fact_id: "valid",
			},
		]);
		expect(
			await findCitationDependents(db, { organizationId: ORG }, ["valid"]),
		).toEqual(["shape-4"]);
	});

	it("answers from the org-scoped citation index without parsing evidence", async () => {
		const plans: string[] = [];
		const queries: string[] = [];
		const { db, add } = fixture((query, sqlite) => {
			if (!/^SELECT/i.test(query)) return;
			queries.push(query);
			plans.push(
				...(
					sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(
							...Array((query.match(/\?/g) ?? []).length).fill(null),
						) as Array<{ detail: string }>
				).map((row) => row.detail),
			);
		});
		for (let i = 0; i < 205; i++)
			add(`head-${String(i).padStart(3, "0")}`, [{ id: "a" }]);
		add("other", [{ id: "a" }], "fictional-other");
		expect(
			await findCitationDependents(db, { organizationId: ORG }, ["a"]),
		).toHaveLength(205);
		expect(queries).toHaveLength(1);
		expect(queries[0]).not.toContain("citation.value");
		expect(
			plans.some((detail) =>
				/SEARCH memory_fact_citations USING (?:COVERING )?INDEX idx_memory_fact_citations_org_cited/.test(
					detail,
				),
			),
		).toBe(true);
	});
});
