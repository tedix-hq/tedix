import { createMigratedPostgres } from "../../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { memoryFacts } from "../../schema/memory-facts";
import { findCitationDependents } from "./fact-citations";

const ORG = "fictional-grove";
async function fixture(observe?: (query: string, params: unknown[]) => void) {
	const { db, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('fictional-grove', 'Grove', 'grove'), ('fictional-other', 'Other', 'other');
	`);
	const add = (
		id: string,
		citations: unknown,
		orgId = ORG,
		source = "consolidation://observation",
	) =>
		engine.query(
			"INSERT INTO memory_facts (id, organization_id, content, fact_type, source, metadata) VALUES ($1, $2, 'Fictional evidence', 'pattern', $3, $4)",
			[
				id,
				orgId,
				source,
				{ consolidation: { evidence: { sources: citations } } },
			],
		);
	const links = async () =>
		(
			await engine.query(
				"SELECT organization_id, consolidated_fact_id, cited_fact_id FROM memory_fact_citations ORDER BY consolidated_fact_id, cited_fact_id",
			)
		).rows;
	return { db, engine, add, links };
}

describe("indexed memory fact citations", () => {
	it("atomically inserts, replaces, removes and deletes links for every metadata writer", async () => {
		const { engine, db, add, links } = await fixture();
		await add("head", [{ id: "a" }, { id: "a" }, { id: "b" }]);
		expect(await links()).toHaveLength(2);
		await db.batch([
			db.update(coreTable(db, memoryFacts)).set({
				metadata: { consolidation: { evidence: { sources: [{ id: "c" }] } } },
			}),
		]);
		expect(await links()).toEqual([
			{
				organization_id: ORG,
				consolidated_fact_id: "head",
				cited_fact_id: "c",
			},
		]);
		await expect(
			engine.exec(
				"UPDATE memory_facts SET organization_id='fictional-other' WHERE id='head'",
			),
		).rejects.toThrow("memory fact organization is immutable");
		expect(
			await findCitationDependents(db, { organizationId: ORG }, ["c"]),
		).toEqual(["head"]);
		expect(
			await findCitationDependents(db, { organizationId: "fictional-other" }, [
				"c",
			]),
		).toEqual([]);
		await engine.exec("UPDATE memory_facts SET metadata='{}' WHERE id='head'");
		expect(await links()).toEqual([]);
		await add("history", [{ id: "a" }]);
		await engine.exec("DELETE FROM memory_facts WHERE id='history'");
		expect(await links()).toEqual([]);
	});

	it("does not roll back canonical writes for malformed citation shapes", async () => {
		const { db, add, links } = await fixture();
		for (const [i, sources] of [
			null,
			"text",
			1,
			{},
			["text", 1, null, {}, { id: 4 }, { id: "valid" }],
		].entries())
			await add(`shape-${i}`, sources);
		expect(await links()).toEqual([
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
		const reads: { query: string; params: unknown[] }[] = [];
		const { db, engine, add } = await fixture((query, params) => {
			if (/^SELECT/i.test(query)) reads.push({ query, params });
		});
		for (let i = 0; i < 205; i++)
			await add(`head-${String(i).padStart(3, "0")}`, [{ id: "a" }]);
		await add("other", [{ id: "a" }], "fictional-other");
		expect(
			await findCitationDependents(db, { organizationId: ORG }, ["a"]),
		).toHaveLength(205);
		expect(reads).toHaveLength(1);
		const { query, params } = reads[0]!;
		expect(query).not.toContain("citation.value");
		// Avoid a sequential scan chosen only because the isolated fixture is small.
		await engine.exec("SET enable_seqscan = off");
		const plan = await engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN ${query}`,
			params,
		);
		expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toMatch(
			/idx_memory_fact_citations_org_cited/,
		);
	});
});
