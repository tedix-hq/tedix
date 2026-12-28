import { memoryFacts, memoryEdges } from "../schema-pg/tables/memory";
import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	getGraphProjectionCanonicalEdgeSample,
	getGraphProjectionCanonicalLifecycleSample,
	getGraphProjectionCanonicalSample,
} from "./graph-projection-health";

const baseTime = "2026-07-18T09:00:00.000Z";
const laterTime = "2026-07-18T10:00:00.000Z";
const newestTime = "2026-07-18T11:00:00.000Z";

async function fixture() {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
	`);
	return {
		db,
		engine,
		insertFact: (input: {
			id: string;
			orgId?: string;
			validTo?: string | null;
			archivedAt?: string | null;
			createdAt?: string;
			updatedAt?: string | null;
		}) =>
			pg.insert(memoryFacts).values({
				id: input.id,
				organizationId: input.orgId ?? "org-1",
				content: input.id,
				factType: "technical",
				validTo: input.validTo,
				archivedAt: input.archivedAt,
				createdAt: input.createdAt ?? baseTime,
				updatedAt: input.updatedAt ?? null,
			}),
		insertEdge: (input: {
			id: string;
			sourceFactId: string;
			targetFactId: string;
			relationType?: typeof memoryEdges.$inferInsert.relationType;
			createdAt?: string;
		}) =>
			pg.insert(memoryEdges).values({
				...input,
				relationType: input.relationType ?? "related_to",
				createdAt: input.createdAt ?? baseTime,
			}),
	};
}

describe("graph projection health samples", () => {
	it("keeps current and historical facts in separate tenant-scoped samples", async () => {
		const { db, insertFact } = await fixture();
		await insertFact({
			id: "z-oldest",
			createdAt: "2026-07-18T08:00:00.000Z",
			updatedAt: "2026-07-18T08:00:00.000Z",
		});
		await insertFact({ id: "older", updatedAt: baseTime });
		await insertFact({ id: "newer", updatedAt: laterTime });
		await insertFact({
			id: "archived",
			archivedAt: laterTime,
			updatedAt: laterTime,
		});
		await insertFact({
			id: "invalidated",
			createdAt: newestTime,
			validTo: newestTime,
		});
		await insertFact({
			id: "foreign-current",
			orgId: "org-2",
			updatedAt: newestTime,
		});
		await insertFact({
			id: "foreign-archived",
			orgId: "org-2",
			archivedAt: newestTime,
		});

		await expect(
			getGraphProjectionCanonicalSample(db, "org-1", 2),
		).resolves.toEqual([
			{ id: "newer", canonicalUpdatedAt: laterTime },
			{ id: "older", canonicalUpdatedAt: baseTime },
		]);
		await expect(
			getGraphProjectionCanonicalLifecycleSample(db, "org-1"),
		).resolves.toEqual([
			{
				id: "invalidated",
				canonicalUpdatedAt: newestTime,
				validTo: newestTime,
				archivedAt: null,
			},
			{
				id: "archived",
				canonicalUpdatedAt: laterTime,
				validTo: null,
				archivedAt: laterTime,
			},
		]);
	});

	it("returns newest edges only when both endpoints are current in the tenant", async () => {
		const { engine, db, insertEdge, insertFact } = await fixture();
		await insertFact({ id: "source" });
		await insertFact({ id: "target" });
		await insertFact({ id: "foreign", orgId: "org-2" });
		await insertFact({ id: "archived", archivedAt: laterTime });
		await insertFact({ id: "invalidated", validTo: laterTime });
		await insertEdge({
			id: "newer",
			sourceFactId: "target",
			targetFactId: "source",
			relationType: "requires",
			createdAt: laterTime,
		});
		await insertEdge({
			id: "older",
			sourceFactId: "source",
			targetFactId: "target",
		});
		await engine.exec(
			"ALTER TABLE memory_edges DISABLE TRIGGER memory_edges_same_org_insert",
		);
		for (const endpoint of ["foreign", "archived", "invalidated"]) {
			await insertEdge({
				id: `to-${endpoint}`,
				sourceFactId: "source",
				targetFactId: endpoint,
			});
			await insertEdge({
				id: `from-${endpoint}`,
				sourceFactId: endpoint,
				targetFactId: "target",
			});
		}

		await engine.exec(
			"ALTER TABLE memory_edges ENABLE TRIGGER memory_edges_same_org_insert",
		);
		await expect(
			getGraphProjectionCanonicalEdgeSample(db, "org-1"),
		).resolves.toEqual([
			{
				id: "newer",
				sourceFactId: "target",
				targetFactId: "source",
				relationType: "requires",
				canonicalCreatedAt: laterTime,
			},
			{
				id: "older",
				sourceFactId: "source",
				targetFactId: "target",
				relationType: "related_to",
				canonicalCreatedAt: baseTime,
			},
		]);
	});

	it("defaults to 25 edges and caps oversized fact and edge samples at 100", async () => {
		const { db, insertEdge, insertFact } = await fixture();
		await insertFact({ id: "source" });
		for (let index = 0; index < 105; index++) {
			const targetFactId = `fact-${index}`;
			await insertFact({ id: targetFactId });
			await insertEdge({
				id: `edge-${index}`,
				sourceFactId: "source",
				targetFactId,
			});
		}

		await expect(
			getGraphProjectionCanonicalSample(db, "org-1", 10_000),
		).resolves.toHaveLength(100);
		await expect(
			getGraphProjectionCanonicalEdgeSample(db, "org-1"),
		).resolves.toHaveLength(25);
		await expect(
			getGraphProjectionCanonicalEdgeSample(db, "org-1", 10_000),
		).resolves.toHaveLength(100);
	});

	it("considers only the 1,000 newest Postgres edges by creation time across tenants", async () => {
		const { db, engine, insertEdge, insertFact } = await fixture();
		await insertFact({ id: "a" });
		await insertFact({ id: "b" });
		await insertFact({ id: "foreign", orgId: "org-2" });
		await insertEdge({
			id: "boundary",
			sourceFactId: "a",
			targetFactId: "b",
			createdAt: laterTime,
		});
		await insertEdge({ id: "outside", sourceFactId: "b", targetFactId: "a" });
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, content, fact_type)
			SELECT 'target-' || n, 'org-2', 'Foreign target', 'technical'
			FROM generate_series(1, 999) AS n;
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type, created_at)
			SELECT 'other-' || n, 'foreign', 'target-' || n, 'related_to', '${newestTime}'
			FROM generate_series(1, 999) AS n;
		`);
		const sample = await getGraphProjectionCanonicalEdgeSample(db, "org-1");
		expect(sample.map((edge) => edge.id)).toEqual(["boundary"]);
	});
});
