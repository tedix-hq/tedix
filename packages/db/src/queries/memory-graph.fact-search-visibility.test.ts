import { createMigratedPostgres } from "../test/test-postgres";
/**
 * `searchFactsWithVisibility` visibility semantics against a migrated Postgres
 * backing. The load-bearing case is the ABSENT `visibilityTediId`: that branch
 * used to apply no visibility condition at all, so any caller without a tedi
 * identity (org operator, API key, service) read every tedi's private facts.
 * The query now defaults that read to `visibility IN ('org','shared')` —
 * least privilege, mirroring `isMemorySearchFactEligible` in apps/api.
 */

import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { searchFactsWithVisibility } from "./memory-graph/fact-search";

type FactSeed = {
	id: string;
	visibility?: "private" | "shared" | "org";
	tediId?: string | null;
	archivedAt?: string | null;
};

async function seed(seeds: FactSeed[]) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org 1', 'org-1');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'Tedi 1', 'tedi-1'), ('tedi-2', 'org-1', 'Tedi 2', 'tedi-2');
	`);
	const insert = `
		INSERT INTO memory_facts
			(id, organization_id, tedi_id, content, fact_type, confidence,
			 visibility, archived_at)
		VALUES ($1, 'org-1', $2, $3, 'observation', 0.9, $4, $5)
	`;
	for (const fact of seeds) {
		await engine.query(insert, [
			fact.id,
			fact.tediId ?? null,
			`content ${fact.id}`,
			fact.visibility ?? "private",
			fact.archivedAt ?? null,
		]);
	}
	return db;
}

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

const FIXTURE: FactSeed[] = [
	{ id: "org-fact", visibility: "org", tediId: null },
	{ id: "shared-fact", visibility: "shared", tediId: "tedi-2" },
	{ id: "own-private", visibility: "private", tediId: "tedi-1" },
	{ id: "other-private", visibility: "private", tediId: "tedi-2" },
	{ id: "unowned-private", visibility: "private", tediId: null },
];

describe("searchFactsWithVisibility", () => {
	it("without a visibilityTediId returns only org and shared facts — never any tedi's private facts", async () => {
		const db = await seed(FIXTURE);
		const rows = await searchFactsWithVisibility(db, {
			organizationId: "org-1",
		});
		expect(ids(rows)).toEqual(["org-fact", "shared-fact"]);
	});

	it("with a visibilityTediId adds exactly that tedi's private facts", async () => {
		const db = await seed(FIXTURE);
		const rows = await searchFactsWithVisibility(db, {
			organizationId: "org-1",
			visibilityTediId: "tedi-1",
		});
		expect(ids(rows)).toEqual(["org-fact", "own-private", "shared-fact"]);
	});

	it("keeps the default archived exclusion alongside the visibility default", async () => {
		const db = await seed([
			...FIXTURE,
			{ id: "archived-org", visibility: "org", archivedAt: "2026-06-16" },
		]);
		const rows = await searchFactsWithVisibility(db, {
			organizationId: "org-1",
		});
		expect(ids(rows)).toEqual(["org-fact", "shared-fact"]);
	});
});
