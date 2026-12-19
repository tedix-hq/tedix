import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import {
	getGraphProjectionCanonicalEdgeSample,
	getGraphProjectionCanonicalLifecycleSample,
	getGraphProjectionCanonicalSample,
} from "./graph-projection-health";

const baseTime = "2026-07-18T09:00:00.000Z";
const laterTime = "2026-07-18T10:00:00.000Z";
const newestTime = "2026-07-18T11:00:00.000Z";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE memory_facts (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			valid_to TEXT,
			archived_at TEXT,
			created_at TEXT,
			updated_at TEXT
		);
		CREATE TABLE memory_edges (
			id TEXT PRIMARY KEY NOT NULL,
			source_fact_id TEXT NOT NULL,
			target_fact_id TEXT NOT NULL,
			relation_type TEXT NOT NULL,
			strength REAL NOT NULL DEFAULT 0.5,
			context TEXT,
			created_at TEXT,
			UNIQUE(source_fact_id, target_fact_id, relation_type)
		);
	`);
	const insert = sqlite.prepare(
		`INSERT INTO memory_facts
			(id, organization_id, valid_to, archived_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const insertEdge = sqlite.prepare(
		`INSERT INTO memory_edges
			(id, source_fact_id, target_fact_id, relation_type, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
	);
	return {
		db: createDbClient(createD1Facade(sqlite)),
		insertFact(input: {
			id: string;
			orgId?: string;
			validTo?: string | null;
			archivedAt?: string | null;
			createdAt?: string;
			updatedAt?: string | null;
		}) {
			insert.run(
				input.id,
				input.orgId ?? "org-1",
				input.validTo ?? null,
				input.archivedAt ?? null,
				input.createdAt ?? baseTime,
				input.updatedAt ?? null,
			);
		},
		insertEdge(input: {
			id: string;
			sourceFactId: string;
			targetFactId: string;
			relationType?: string;
			createdAt?: string;
		}) {
			insertEdge.run(
				input.id,
				input.sourceFactId,
				input.targetFactId,
				input.relationType ?? "related_to",
				input.createdAt ?? baseTime,
			);
		},
	};
}

describe("D1 graph projection health samples", () => {
	it("keeps current and historical facts in separate tenant-scoped samples", async () => {
		const { db, insertFact } = fixture();
		insertFact({ id: "z-oldest", createdAt: "2026-07-18T08:00:00.000Z" });
		insertFact({ id: "older" });
		insertFact({ id: "newer", updatedAt: laterTime });
		insertFact({ id: "archived", archivedAt: laterTime, updatedAt: laterTime });
		insertFact({
			id: "invalidated",
			createdAt: newestTime,
			validTo: newestTime,
		});
		insertFact({
			id: "foreign-current",
			orgId: "org-2",
			updatedAt: newestTime,
		});
		insertFact({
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
		const { db, insertEdge, insertFact } = fixture();
		insertFact({ id: "source" });
		insertFact({ id: "target" });
		insertFact({ id: "foreign", orgId: "org-2" });
		insertFact({ id: "archived", archivedAt: laterTime });
		insertFact({ id: "invalidated", validTo: laterTime });
		insertEdge({
			id: "newer",
			sourceFactId: "target",
			targetFactId: "source",
			relationType: "requires",
			createdAt: laterTime,
		});
		insertEdge({ id: "older", sourceFactId: "source", targetFactId: "target" });
		for (const endpoint of ["foreign", "archived", "invalidated"]) {
			insertEdge({
				id: `to-${endpoint}`,
				sourceFactId: "source",
				targetFactId: endpoint,
			});
			insertEdge({
				id: `from-${endpoint}`,
				sourceFactId: endpoint,
				targetFactId: "target",
			});
		}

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
		const { db, insertEdge, insertFact } = fixture();
		insertFact({ id: "source" });
		for (let index = 0; index < 105; index++) {
			const targetFactId = `fact-${index}`;
			insertFact({ id: targetFactId });
			insertEdge({ id: `edge-${index}`, sourceFactId: "source", targetFactId });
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

	it("considers only the last 1,000 D1 edge rows across tenants", async () => {
		const { db, insertEdge, insertFact } = fixture();
		insertFact({ id: "a" });
		insertFact({ id: "b" });
		insertFact({ id: "foreign", orgId: "org-2" });
		insertEdge({
			id: "outside",
			sourceFactId: "a",
			targetFactId: "b",
			createdAt: newestTime,
		});
		insertEdge({ id: "boundary", sourceFactId: "b", targetFactId: "a" });
		for (let index = 0; index < 999; index++) {
			insertEdge({
				id: `other-${index}`,
				sourceFactId: "foreign",
				targetFactId: "foreign",
				relationType: `kind-${index}`,
			});
		}

		const sample = await getGraphProjectionCanonicalEdgeSample(db, "org-1");
		expect(sample.map((edge) => edge.id)).toEqual(["boundary"]);
	});
});
