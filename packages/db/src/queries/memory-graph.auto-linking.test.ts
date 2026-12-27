import { createMigratedPostgres } from "../test/test-postgres";
import { describe, it, expect, onTestFinished } from "vite-plus/test";
import {
	listAutoLinkFacts,
	createAutoLinkEdge,
} from "./memory-graph/auto-linking";
import { countEdgesForFact } from "./memory-graph/edges";
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('org', 'Example', 'example'), ('foreign', 'Foreign', 'foreign');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('t1', 'org', 'Owner', 'owner');
		INSERT INTO memory_domains (id, organization_id, name) VALUES
			('domain', 'org', 'Domain'), ('foreign-domain', 'foreign', 'Foreign Domain');
		INSERT INTO memory_facts (id, organization_id, domain_id, content, fact_type, visibility, tedi_id, memory_scope) VALUES
			('a', 'org', 'domain', 'Content a', 'fact', 'org', NULL, 'org'),
			('b', 'org', 'domain', 'Content b', 'fact', 'shared', NULL, 'org'),
			('private', 'org', 'domain', 'Content private', 'fact', 'private', 't1', 'org'),
			('foreign', 'foreign', 'foreign-domain', 'Content foreign', 'fact', 'org', NULL, 'org');
	`);
	return { db, engine };
}
describe("canonical Jev graph storage boundaries", () => {
	it("uses least-privilege visibility and exact selections", async () => {
		const { engine, db } = await fixture();
		expect(
			(await listAutoLinkFacts(db, { organizationId: "org" }))
				.map((f) => f.id)
				.sort(),
		).toEqual(["a", "b"]);
		expect(
			(await listAutoLinkFacts(db, { organizationId: "org", tediId: "t1" }))
				.map((f) => f.id)
				.sort(),
		).toEqual(["a", "b", "private"]);
		expect(
			await listAutoLinkFacts(db, {
				organizationId: "org",
				factIds: ["foreign"],
			}),
		).toEqual([]);
		await engine.exec(
			"UPDATE memory_facts SET review_status='rejected' WHERE id='a';UPDATE memory_facts SET valid_to='2026-01-01' WHERE id='b'",
		);
		expect(await listAutoLinkFacts(db, { organizationId: "org" })).toEqual([]);
	});
	it("writes only current eligible bytes, preserves lifecycle, and deduplicates reverse edges", async () => {
		const { engine, db } = await fixture();
		const [a, b] = await listAutoLinkFacts(db, { organizationId: "org" });
		const input = {
			id: "edge",
			source: a!,
			target: b!,
			relationType: "supersedes" as const,
			context: "judgment",
		};
		expect(await createAutoLinkEdge(db, { organizationId: "org" }, input)).toBe(
			true,
		);
		expect(
			await createAutoLinkEdge(
				db,
				{ organizationId: "org" },
				{ ...input, id: "reverse", source: b!, target: a! },
			),
		).toBe(false);
		expect(
			(
				await engine.query("SELECT valid_to FROM memory_facts WHERE id = $1", [
					a!.id,
				])
			).rows[0]?.valid_to,
		).toBeNull();
		await engine.exec(
			"DELETE FROM memory_edges; UPDATE memory_facts SET content='changed' WHERE id='a'",
		);
		expect(
			await createAutoLinkEdge(
				db,
				{ organizationId: "org" },
				{ ...input, id: "stale" },
			),
		).toBe(false);
	});
	it("atomically caps both endpoints and cannot cross private/public scope", async () => {
		const { engine, db } = await fixture();
		const facts = await listAutoLinkFacts(db, {
			organizationId: "org",
			tediId: "t1",
		});
		const a = facts.find((f) => f.id === "a")!,
			b = facts.find((f) => f.id === "b")!,
			privateFact = facts.find((f) => f.id === "private")!;
		const base = {
			id: "edge",
			source: a,
			target: b,
			relationType: "related_to" as const,
			context: "judgment",
		};
		expect(
			await createAutoLinkEdge(
				db,
				{ organizationId: "org", tediId: "t1" },
				{ ...base, target: privateFact },
			),
		).toBe(false);
		await engine.exec(`
				INSERT INTO memory_facts (id, organization_id, content, fact_type)
				SELECT 'other' || i, 'org', 'Other fact', 'technical'
				FROM generate_series(0, 19) AS i
			`);
		for (let i = 0; i < 20; i++)
			await engine.query(
				"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type) VALUES ($1, $2, $3, $4)",
				[`e${i}`, `other${i}`, b.id, "related_to"],
			);
		expect(await createAutoLinkEdge(db, { organizationId: "org" }, base)).toBe(
			false,
		);
		await engine.exec("DELETE FROM memory_edges");
		for (let i = 0; i < 20; i++)
			await engine.query(
				"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type) VALUES ($1, $2, $3, $4)",
				[`source${i}`, a.id, `other${i}`, "related_to"],
			);
		expect(await createAutoLinkEdge(db, { organizationId: "org" }, base)).toBe(
			false,
		);
		await engine.exec(`
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
			SELECT 'target' || i, 'other' || i, 'b', 'related_to' FROM generate_series(0, 19) i;
			UPDATE memory_facts SET archived_at = '2026-01-01' WHERE id = 'other0';
			UPDATE memory_facts SET valid_to = '2026-01-01' WHERE id = 'other1';
			UPDATE memory_facts SET topic_key = 'learning-feed:decision:pending', review_status = 'pending' WHERE id = 'other2';
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
			VALUES ('replacement', 'other4', 'other3', 'supersedes');
		`);
		expect(await createAutoLinkEdge(db, { organizationId: "org" }, base)).toBe(
			true,
		);
		expect(await countEdgesForFact(db, { organizationId: "org" }, a.id)).toBe(
			17,
		);
		expect(await countEdgesForFact(db, { organizationId: "org" }, b.id)).toBe(
			17,
		);
		await engine.exec(
			"DELETE FROM memory_edges; UPDATE memory_facts SET review_status='rejected' WHERE id='b'",
		);
		expect(await createAutoLinkEdge(db, { organizationId: "org" }, base)).toBe(
			false,
		);
	});
});
