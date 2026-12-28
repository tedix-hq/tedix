import { describe, expect, it } from "vite-plus/test";
import { getDecisionGraphBackfillCheckpoint } from "@tedix/db/queries/decision-graph-backfill/checkpoints";
import { memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import { workInteractions } from "@tedix/db/schema-pg/tables/work-interactions";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import {
	runDecisionGraphBackfillPage,
	runScheduledDecisionGraphBackfill,
} from "./decision-graph-backfill";

const HARBOR = "fictional-harbor";
const RIDGE = "fictional-ridge";
const TIME = "2026-06-01T10:00:00.000Z";
const card = {
	orgId: HARBOR,
	kind: "question",
	subject: "Audit",
	prompt: "Review the plan",
	creatorType: "system",
	creatorId: "tedix",
	targetType: "user",
	targetId: "person-river",
	createdAt: TIME,
} as const;

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, HARBOR, RIDGE);
	// Historical cards may already be cancelled when the backfill reads them.
	await engine.exec(
		"ALTER TABLE work_interactions DISABLE TRIGGER work_interaction_insert_guard",
	);
	const readEdges = async () =>
		(
			await engine.query(
				"SELECT org_id, kind, from_id, to_id FROM decision_edges ORDER BY org_id, kind, from_id, to_id",
			)
		).rows;
	const readCheckpoints = async () =>
		(await engine.query("SELECT schedule_id FROM platform_cron_checkpoints"))
			.rows;
	return { engine, db, readEdges, readCheckpoints };
}

describe("decision graph backfill", () => {
	it("previews without writes and resumes past malformed cards without gaps or duplicates", async () => {
		const { engine, db, readEdges, readCheckpoints } = await fixture();
		await db.insert(workItems).values({
			id: "harbor-work",
			orgId: HARBOR,
			title: "Harbor audit",
			admissionSpecRevision: "test",
			createdAt: TIME,
		});
		await engine.query(
			`INSERT INTO work_interactions
					 (id, org_id, work_item_id, kind, status, subject, prompt, creator_type, creator_id, created_at, metadata)
					 VALUES ('card-00', $1, 'harbor-work', 'question', 'cancelled', 'Audit', 'Review the plan', 'system', 'tedix', $2, '"{"'::jsonb)`,
			[HARBOR, TIME],
		);
		const middleIds = Array.from(
			{ length: 49 },
			(_, index) => `card-${String(index + 1).padStart(2, "0")}`,
		);
		await db.insert(workInteractions).values([
			...middleIds.map((id) => ({ ...card, id })),
			{
				...card,
				id: "card-50",
				status: "cancelled",
				metadata: {
					curation: {
						successorId: "card-01",
						retirement: { reason: "duplicate" },
					},
				},
			},
			{ ...card, id: "card-foreign", orgId: RIDGE },
		]);

		const firstPage = { cursor: null, limit: 50, dryRun: true };
		const preview = await runDecisionGraphBackfillPage(db, HARBOR, firstPage);
		expect(preview.counts.card_from_work).toBe(1);
		expect(preview.counts.involves).toBe(49);
		expect(await readEdges()).toEqual([]);
		expect(await readCheckpoints()).toEqual([]);
		await expect(
			runDecisionGraphBackfillPage(db, RIDGE, {
				...firstPage,
				cursor: preview.nextCursor,
			}),
		).rejects.toThrow("another organization");

		const writePage = { ...firstPage, dryRun: false };
		const first = await runDecisionGraphBackfillPage(db, HARBOR, writePage);
		await runDecisionGraphBackfillPage(db, HARBOR, writePage);
		await runDecisionGraphBackfillPage(db, HARBOR, {
			...writePage,
			cursor: first.nextCursor,
		});
		expect(await readEdges()).toEqual([
			{
				org_id: HARBOR,
				kind: "card_from_work",
				from_id: "card-00",
				to_id: "harbor-work",
			},
			...[...middleIds, "card-50"].map((id) => ({
				org_id: HARBOR,
				kind: "involves",
				from_id: id,
				to_id: "person-river",
			})),
			{
				org_id: HARBOR,
				kind: "same_as",
				from_id: "card-50",
				to_id: "card-01",
			},
			{
				org_id: HARBOR,
				kind: "supersedes",
				from_id: "card-01",
				to_id: "card-50",
			},
		]);
	});

	it("retries a failed scheduled write and finishes both tenants without linking foreign Work", async () => {
		const { engine, db, readEdges, readCheckpoints } = await fixture();
		await db.insert(workInteractions).values([
			{ ...card, id: "harbor-card" },
			{ ...card, id: "ridge-card", orgId: RIDGE },
		]);
		await db.insert(workItems).values({
			id: "ridge-work",
			orgId: RIDGE,
			title: "Ridge audit",
			admissionSpecRevision: "test",
			createdAt: TIME,
		});
		const instruction = {
			content: "Use the reviewed plan",
			factType: "decision",
			status: "active",
			reviewStatus: "confirmed",
			usePolicy: "can_use_as_instruction",
			metadata: { workItemId: "ridge-work" },
			createdAt: TIME,
		} as const;
		await db.insert(memoryFacts).values([
			{ ...instruction, id: "foreign-link", organizationId: HARBOR },
			{ ...instruction, id: "ridge-plan", organizationId: RIDGE },
		]);

		await engine.exec(
			`CREATE FUNCTION fail_edges() RETURNS trigger LANGUAGE plpgsql AS $$
				 BEGIN RAISE EXCEPTION 'simulated outage'; END; $$;
				 CREATE TRIGGER fail_edges BEFORE INSERT ON decision_edges
				 FOR EACH ROW EXECUTE FUNCTION fail_edges()`,
		);
		await expect(runScheduledDecisionGraphBackfill(db)).rejects.toThrow(
			"simulated outage",
		);
		expect(await readCheckpoints()).toEqual([]);
		await engine.exec("DROP TRIGGER fail_edges ON decision_edges");

		for (let tick = 0; tick < 30; tick++)
			await runScheduledDecisionGraphBackfill(db);
		for (const org of [HARBOR, RIDGE])
			expect(await getDecisionGraphBackfillCheckpoint(db, `org:${org}`)).toBe(
				"done",
			);
		expect(await readEdges()).toEqual([
			{
				org_id: HARBOR,
				kind: "involves",
				from_id: "harbor-card",
				to_id: "person-river",
			},
			{
				org_id: RIDGE,
				kind: "decided_by",
				from_id: "ridge-work",
				to_id: "ridge-plan",
			},
			{
				org_id: RIDGE,
				kind: "involves",
				from_id: "ridge-card",
				to_id: "person-river",
			},
		]);
	});
});
