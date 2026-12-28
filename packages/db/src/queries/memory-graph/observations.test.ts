import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { memoryFacts } from "../../schema-pg/tables/memory";
import { consolidateMemory } from "./consolidation";
import { preferConsolidatedFacts } from "./consolidation-evidence";
import { readConsolidation } from "./consolidation-format";
import { listMemoryObservations } from "./observations";
import { invalidateFact } from "./fact-lifecycle";
const ORG = "fictional-grove";
async function fixture(
	beforeQuery?: (query: string, engine: PostgresTestEngine) => void,
) {
	const { db, pg, engine, close } = await createMigratedPostgres((query) => {
		beforeQuery?.(query, engine);
	});
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('fictional-grove', 'Grove', 'grove')",
	);

	const add = async (id: string) => {
		await pg.insert(memoryFacts).values({
			id,
			organizationId: ORG,
			content: `Fictional ${id} evidence.`,
			factType: "technical",
			topicKey: "fixture-topic",
			reviewStatus: "confirmed",
			status: "active",
			visibility: "org",
			memoryScope: "org",
		});
	};
	const verifyLinks = async () => {
		const rows = await listMemoryObservations(
			db,
			{ organizationId: ORG },
			{
				includeHistory: true,
			},
		);
		for (const row of rows) {
			const { rows: links } = await engine.query<{ cited_fact_id: string }>(
				"SELECT cited_fact_id FROM memory_fact_citations WHERE consolidated_fact_id = $1 ORDER BY cited_fact_id",
				[row.id],
			);
			expect(links.map((link) => link.cited_fact_id)).toEqual(
				[
					...new Set(
						readConsolidation(row)?.evidence.sources.map((source) => source.id),
					),
				].sort(),
			);
		}
	};
	return { db, add, verifyLinks };
}
describe("consolidation citation link parity", () => {
	it("keeps heads and immutable history in step when evidence is replaced and fully retracted", async () => {
		const { db, add, verifyLinks } = await fixture();
		await add("a");
		await add("b");
		await consolidateMemory(db, { organizationId: ORG });
		await verifyLinks();
		await add("c");
		await consolidateMemory(db, { organizationId: ORG });
		await verifyLinks();
		await invalidateFact(db, { organizationId: ORG }, "a");
		await verifyLinks();
		await invalidateFact(db, { organizationId: ORG }, "b");
		await verifyLinks();
		await invalidateFact(db, { organizationId: ORG }, "c");
		await verifyLinks();
	});
	it("does not replace a winning head's links when a concurrent refresh loses its CAS", async () => {
		let compete = false;
		let winner: Promise<{ affectedRows: number }> | undefined;
		const { db, add, verifyLinks } = await fixture((query, engine) => {
			if (!compete || !query.startsWith('update "memory_facts" set "id"'))
				return;
			compete = false;
			// Start the competing commit before the fixture sends the guarded batch.
			winner = engine.query(`
				UPDATE memory_facts SET metadata = jsonb_set(jsonb_set(jsonb_set(
					metadata, '{consolidation,evidence,sources}',
					(SELECT jsonb_agg(evidence.source)
					 FROM jsonb_array_elements(metadata #> '{consolidation,evidence,sources}') AS evidence(source)
					 WHERE evidence.source->>'id' = 'b')),
					'{consolidation,evidence,supportCount}', '1'),
					'{consolidation,fingerprint}', '"fixture-concurrent-winner"')
				WHERE source = 'consolidation://observation' AND archived_at IS NULL
			`);
		});
		await add("a");
		await add("b");
		await consolidateMemory(db, { organizationId: ORG });
		await add("c");
		compete = true;
		await consolidateMemory(db, { organizationId: ORG });
		expect(await winner).toMatchObject({ affectedRows: 1 });
		await verifyLinks();
	});
});
