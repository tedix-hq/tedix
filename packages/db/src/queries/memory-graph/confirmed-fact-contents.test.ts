import { createMigratedPostgres } from "../../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import { memoryFacts } from "../../schema-pg/tables/memory";
import { listConfirmedOrgFactContents } from "./fact-search";

it("reads only confirmed, active, org-visible facts through an index seek", async () => {
	let read: { query: string; params: unknown[] } | undefined;
	const { db, pg, engine, close } = await createMigratedPostgres(
		(query, params) => {
			if (/^select/i.test(query)) read = { query, params };
		},
	);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-example', 'Example', 'example'), ('other-org', 'Other', 'other');
	`);
	const fact = (
		id: string,
		overrides: Partial<typeof memoryFacts.$inferInsert> = {},
	) =>
		pg.insert(memoryFacts).values({
			id,
			organizationId: "org-example",
			content: id,
			factType: "lesson",
			reviewStatus: "confirmed",
			status: "active",
			visibility: "org",
			...overrides,
		} as typeof memoryFacts.$inferInsert);
	await fact("kept");
	await fact("shared", { visibility: "shared" });
	await fact("pending", { reviewStatus: "pending" });
	await fact("archived", { archivedAt: "2026-11-01T00:00:00Z" });
	await fact("private", { visibility: "private" });
	await fact("graph", { memoryScope: "graph" });
	await fact("foreign", { organizationId: "other-org" });
	await engine.exec(`
		INSERT INTO memory_facts (id, organization_id, content, fact_type, review_status, status, visibility)
			SELECT 'unreviewed-' || i, 'org-example', 'Unreviewed fact', 'lesson', 'pending', 'active', 'org'
			FROM generate_series(1, 1500) AS i;
		ANALYZE memory_facts;
	`);
	const contents = await listConfirmedOrgFactContents(db, {
		organizationId: "org-example",
	});
	expect(contents.sort()).toEqual(["kept", "shared"]);
	expect(read).toBeDefined();
	await engine.exec("SET enable_seqscan = off");
	const plan = await engine.query<{ "QUERY PLAN": string }>(
		`EXPLAIN ${read!.query}`,
		read!.params,
	);
	const details = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
	expect(details).toMatch(/idx_memory_facts_visibility_policy_updated/);
	expect(details).toMatch(/Index Cond:.*organization_id/);
	expect(details).not.toMatch(/Seq Scan on memory_facts/);
});
