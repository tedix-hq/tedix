import { memoryFacts } from "../schema-pg/core";
import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	decayConfidence,
	archiveLowConfidence,
	promoteFromProbation,
	resetCollapsedConfidence,
} from "./memory-graph/fact-lifecycle";
async function fixture() {
	const { db, engine, pg, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('org', 'Example', 'example'), ('other', 'Other', 'other');
		INSERT INTO memory_facts (id, organization_id, content, fact_type, status, confidence, created_at, updated_at)
			VALUES ('selected', 'org', 'Selected', 'technical', NULL, 0.05, '2020-01-01', '2020-01-01'),
				('outside', 'org', 'Outside', 'technical', NULL, 0.05, '2020-01-01', '2020-01-01'),
				('foreign', 'other', 'Foreign', 'technical', NULL, 0.05, '2020-01-01', '2020-01-01');
	`);
	return { db, engine, pg };
}
describe("reflection selection bounds lifecycle writes", () => {
	it("promotes used afterTurn facts unless the evidence check rejected them", async () => {
		const { engine, db, pg } = await fixture();
		const insert = (
			id: string,
			verdict: string | null,
			organizationId = "org",
			source = `observation://turn/${id}`,
		) =>
			pg.insert(memoryFacts).values({
				id,
				organizationId,
				content: id,
				factType: "technical",
				status: "probation",
				source,
				metadata: verdict === null ? null : { memoryQuality: { verdict } },
				accessCount: 1,
			});
		await insert("supported", "supported");
		await insert("inconclusive", "uncertain");
		await insert("legacy", null);
		await insert("rejected", "unsupported");
		await insert("legacy-rejected", "transient_or_unsupported");
		await insert(
			"other-producer",
			"unsupported",
			"org",
			"home:reflection:org:event",
		);
		await insert("foreign-supported", "supported", "other");

		expect(await promoteFromProbation(db, { organizationId: "org" }, 1)).toBe(
			4,
		);
		const { rows: statuses } = await engine.query<{
			id: string;
			status: string;
		}>("SELECT id, status FROM memory_facts WHERE status IS NOT NULL");
		expect(
			Object.fromEntries(statuses.map(({ id, status }) => [id, status])),
		).toEqual({
			supported: "active",
			inconclusive: "active",
			legacy: "active",
			rejected: "probation",
			"legacy-rejected": "probation",
			"other-producer": "active",
			"foreign-supported": "probation",
		});
	});
	it("resets only selected facts within the organization", async () => {
		const { engine, db } = await fixture();
		expect(
			await resetCollapsedConfidence(db, { organizationId: "org" }, 0.8, [
				"selected",
				"foreign",
			]),
		).toBe(1);
		expect(
			(
				await engine.query(
					"SELECT confidence FROM memory_facts WHERE id='outside'",
				)
			).rows[0]?.confidence,
		).toBe(0.05);
		expect(
			(
				await engine.query(
					"SELECT confidence FROM memory_facts WHERE id='foreign'",
				)
			).rows[0]?.confidence,
		).toBe(0.05);
	});
	it("decays and archives only the selected facts", async () => {
		const { engine, db } = await fixture();
		expect(
			await decayConfidence(db, { organizationId: "org" }, 0.99, 0.1, {
				factIds: ["selected"],
			}),
		).toBe(1);
		expect(
			(
				await archiveLowConfidence(db, { organizationId: "org" }, 0.2, {
					factIds: ["selected"],
				})
			).archivedIds,
		).toEqual(["selected"]);
		expect(
			(
				await engine.query(
					"SELECT archived_at FROM memory_facts WHERE id='outside'",
				)
			).rows[0]?.archived_at,
		).toBeNull();
	});
	it("treats an empty selection as no work", async () => {
		const { db } = await fixture();
		expect(
			await resetCollapsedConfidence(db, { organizationId: "org" }, 0.8, []),
		).toBe(0);
		expect(
			await decayConfidence(db, { organizationId: "org" }, 0.99, 0.1, {
				factIds: [],
			}),
		).toBe(0);
		expect(
			await archiveLowConfidence(db, { organizationId: "org" }, 0.2, {
				factIds: [],
			}),
		).toEqual({ count: 0, archivedIds: [] });
	});
});
