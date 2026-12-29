import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { listRecentPeopleFacts } from "./memory-entity-resolution-reads";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'Org 1', 'org-1'), ('org-2', 'Org 2', 'org-2');
	`);
	const fact = (id: string, org: string, updated: string) =>
		engine.query(
			"INSERT INTO memory_facts (id, organization_id, content, fact_type, visibility, updated_at) VALUES ($1, $2, $1, 'observation', 'org', $3)",
			[id, org, updated],
		);
	const mention = (id: string, org: string, factId: string, type: string) =>
		engine.query(
			"INSERT INTO memory_entity_mentions (id, organization_id, occurrence_key, source_fact_id, surface_form, normalized_form, proposed_type, extractor, extractor_version, confidence, created_at) VALUES ($1, $2, $1, $3, 'Ada', 'ada', $4, 'fixture', '1', 1, '2026-10-24T00:00:00Z')",
			[id, org, factId, type],
		);
	return { db, fact, mention };
}
describe("bounded people recall", () => {
	it("reads only this organization's recent facts with people mentions", async () => {
		const f = await fixture();
		await f.fact("person", "org-1", "2026-10-24T00:00:00Z");
		await f.mention("m1", "org-1", "person", "person");
		await f.fact("other-tenant", "org-2", "2026-10-25T00:00:00Z");
		await f.mention("m2", "org-2", "other-tenant", "person");
		await f.fact("old", "org-1", "2026-10-01T00:00:00Z");
		await f.mention("m3", "org-1", "old", "person");
		await f.fact("tool", "org-1", "2026-10-24T00:00:00Z");
		await f.mention("m4", "org-1", "tool", "tool");
		await f.fact("foreign-mention", "org-1", "2026-10-25T00:00:00Z");
		await f.mention("m5", "org-2", "foreign-mention", "person");
		expect(
			(
				await listRecentPeopleFacts(f.db, {
					organizationId: "org-1",
					since: "2026-10-18T00:00:00Z",
				})
			).map((fact) => fact.id),
		).toEqual(["person"]);
	});
	it("limits the candidate pool before looking up mentions", async () => {
		const f = await fixture();
		await f.fact("outside-pool", "org-1", "2026-10-23T00:00:00Z");
		await f.mention("person", "org-1", "outside-pool", "person");
		for (let i = 0; i < 50; i++)
			await f.fact(`newer-${i}`, "org-1", "2026-10-24T00:00:00Z");
		expect(
			await listRecentPeopleFacts(f.db, {
				organizationId: "org-1",
				since: "2026-10-18T00:00:00Z",
			}),
		).toEqual([]);
	});
	it("returns each matching candidate even when another has 200 person mentions", async () => {
		const f = await fixture();
		await f.fact("a-many", "org-1", "2026-10-25T00:00:00Z");
		for (let i = 0; i < 200; i++) {
			await f.mention(`many-${i}`, "org-1", "a-many", "person");
		}
		await f.fact("z-one", "org-1", "2026-10-24T00:00:00Z");
		await f.mention("one", "org-1", "z-one", "person");
		expect(
			(
				await listRecentPeopleFacts(f.db, {
					organizationId: "org-1",
					since: "2026-10-18T00:00:00Z",
				})
			).map((fact) => fact.id),
		).toEqual(["a-many", "z-one"]);
	});
});
