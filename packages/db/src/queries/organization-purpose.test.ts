import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { eq } from "drizzle-orm";
import { onTestFinished, describe, expect, it } from "vite-plus/test";
import { tediObjectives } from "../schema/tedi-objectives";
import { workItems } from "../schema/work-items";
import { createPurposeCharterRevision } from "./organization-purpose/charter-revisions";
import { getOrganizationOwnerBrief } from "./organization-purpose/owner-brief";
import { createObjective } from "./tedi-objectives";
import { createWorkItem } from "./work-items/work-item-create";

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example');
 INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'Example', 'example');`,
	);
	return db;
}

const ORG = "org-1";
const NOW = "2026-07-19T08:00:00.000Z";
// ACTIVE purpose-exception expiry anchored to the fixture clock (NOW+5d): the
// brief is evaluated with an explicit `now: NOW`, never the wall clock, so the
// active-vs-expired branch stays deterministic (wall-clock-relative class: see
// work-items-selection.test.ts T_BASE note).
const ACTIVE_EXPIRY = new Date(
	Date.parse(NOW) + 5 * 24 * 60 * 60 * 1000,
).toISOString();

describe("organization purpose", () => {
	it("surfaces marketing results without turning weak outcomes into owner blockers", async () => {
		const db = await fixture();
		await db.insert(coreTable(db, tediObjectives)).values({
			id: "objective-marketing",
			orgId: ORG,
			title: "Marketing",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			createdAt: NOW,
			updatedAt: NOW,
		});
		await db.insert(coreTable(db, workItems)).values([
			{
				id: "evaluation-zero",
				orgId: ORG,
				admissionSpecRevision: "r1",
				title: "Evaluate durable worker guide after 7 days",
				disposition: "completed",
				priority: "high",
				objectiveId: "objective-marketing",
				metadata: {
					marketingEvaluation: {
						version: 1,
						kind: "checkpoint",
						windowDays: 7,
						notBefore: "2026-07-18T08:00:00.000Z",
						result: {
							status: "zero",
							metrics: { searchClicks: 0, signups: 0 },
							qualifiedDemandCount: 0,
							summary: "No attributable movement yet.",
						},
						review: {
							version: 1,
							accepted: true,
							reviewerType: "tedi",
							reviewerId: "ceo",
						},
					},
				},
				createdAt: "2026-07-18T08:00:00.000Z",
				updatedAt: NOW,
				completedAt: NOW,
			},
			{
				id: "evaluation-pending-review",
				orgId: ORG,
				admissionSpecRevision: "r1",
				title: "Review proposed day-90 outcome",
				disposition: "proposed",
				priority: "normal",
				objectiveId: "objective-marketing",
				metadata: {
					marketingEvaluation: {
						version: 1,
						kind: "checkpoint",
						windowDays: 90,
						notBefore: "2026-07-18T08:00:00.000Z",
						result: {
							status: "observed",
							metrics: { signups: 1 },
							qualifiedDemandCount: 0,
							summary: "One attributable signup is pending review.",
						},
					},
				},
				createdAt: "2026-07-18T08:00:00.000Z",
				updatedAt: NOW,
			},
			{
				id: "evaluation-due",
				orgId: ORG,
				admissionSpecRevision: "r1",
				title: "Evaluate category page after 28 days",
				disposition: "proposed",
				priority: "normal",
				objectiveId: "objective-marketing",
				metadata: {
					marketingEvaluation: {
						version: 1,
						kind: "checkpoint",
						windowDays: 28,
						notBefore: NOW,
					},
				},
				createdAt: "2026-07-18T08:00:00.000Z",
			},
		]);

		const brief = await getOrganizationOwnerBrief(db, { orgId: ORG, now: NOW });
		expect(brief.needsJudgment).toEqual([]);
		const reasons = Object.fromEntries(
			brief.outcomes.map((item) => [item.id, item.reason]),
		);
		expect(reasons["evaluation-zero"]).toContain("Day 7: zero");
		expect(reasons["evaluation-due"]).toContain("not reviewed");
		expect(reasons["evaluation-pending-review"]).toContain("proposed observed");
		expect(brief.outcomes.every((item) => item.blocking === false)).toBe(true);
	});

	it("counts an exception at the exact expiry boundary only as expired", async () => {
		const db = await fixture();
		await db.insert(coreTable(db, workItems)).values({
			id: "expiry-boundary",
			orgId: ORG,
			admissionSpecRevision: "r1",
			title: "expiry-boundary",
			disposition: "accepted",
			workClass: "incident",
			purposeExceptionExpiresAt: NOW,
			createdAt: "2026-07-19T07:00:00.000Z",
			updatedAt: NOW,
		});
		const brief = await getOrganizationOwnerBrief(db, { orgId: ORG, now: NOW });
		expect(brief.drift.activeOperationalExceptionCount).toBe(0);
		expect(brief.drift.expiredOperationalExceptionCount).toBe(1);
	});

	it("backfills legacy objectives, links new objectives, and returns a bounded owner brief", async () => {
		const db = await fixture();
		const legacyObjective = await createObjective(db, {
			id: "objective-legacy",
			tediId: "tedi-1",
			orgId: ORG,
			title: "Preserve existing direction",
			type: "standing",
			createdAt: NOW,
		});
		expect(legacyObjective.purposeCharterId).toBeNull();
		await createPurposeCharterRevision(db, {
			id: "charter-1",
			orgId: ORG,
			purpose: "Preserve existing direction",
			revisionReason: "Initial charter",
			createdAt: NOW,
		});
		const backfilled = await db.query.tediObjectives.findFirst({
			where: { id: legacyObjective.id },
		});
		expect(backfilled?.purposeCharterId).toBe("charter-1");
		const objective = await createObjective(db, {
			id: "objective-1",
			tediId: "tedi-1",
			orgId: ORG,
			title: "Prove owner value",
			type: "standing",
			createdAt: NOW,
		});
		expect(objective.purposeCharterId).toBe("charter-1");

		await createWorkItem(db, {
			id: "review-1",
			orgId: ORG,
			title: "Choose the category promise",
			priority: "high",
			objectiveId: objective.id,
			sourceIntentId: "review-1",
			metadata: {
				ownerAttention: {
					requiresOwner: true,
					question: "Which category promise best matches your product taste?",
				},
			},
			createdAt: NOW,
		});
		await createWorkItem(db, {
			id: "review-noise",
			orgId: ORG,
			title: "Review routine execution evidence",
			priority: "urgent",
			objectiveId: objective.id,
			sourceIntentId: "review-noise",
			createdAt: NOW,
		});
		await createWorkItem(db, {
			id: "blocked-1",
			orgId: ORG,
			title: "Restore owner brief truth",
			priority: "urgent",
			workClass: "incident",
			purposeExceptionExpiresAt: ACTIVE_EXPIRY,
			sourceIntentId: "blocked-1",
			createdAt: NOW,
		});
		await createWorkItem(db, {
			id: "done-1",
			orgId: ORG,
			title: "Validate buyer evidence",
			priority: "normal",
			objectiveId: objective.id,
			sourceIntentId: "done-1",
			createdAt: NOW,
		});
		await db
			.update(coreTable(db, workItems))
			.set({ disposition: "accepted", acceptedAt: NOW, updatedAt: NOW })
			.where(eq(workItems.id, "review-1"));
		await db
			.update(coreTable(db, workItems))
			.set({ disposition: "accepted", acceptedAt: NOW, updatedAt: NOW })
			.where(eq(workItems.id, "review-noise"));
		await db
			.update(coreTable(db, workItems))
			.set({ disposition: "accepted", acceptedAt: NOW, updatedAt: NOW })
			.where(eq(workItems.id, "blocked-1"));
		await db
			.update(coreTable(db, workItems))
			.set({ disposition: "completed", updatedAt: NOW, completedAt: NOW })
			.where(eq(workItems.id, "done-1"));

		const brief = await getOrganizationOwnerBrief(db, { orgId: ORG, now: NOW });
		expect(brief.needsJudgment.map((item) => item.id)).toEqual(["review-1"]);
		expect(brief.needsJudgment[0]?.reason).toBe(
			"Which category promise best matches your product taste?",
		);
		expect(brief.exceptions.map((item) => item.id)).toEqual(["blocked-1"]);
		expect(brief.outcomes.map((item) => item.id)).toEqual(["done-1"]);
		expect(brief.drift).toMatchObject({
			severity: "watch",
			activeObjectiveCount: 2,
			unlinkedObjectiveCount: 0,
			openWorkCount: 3,
			unlinkedOpenWorkCount: 1,
			activeOperationalExceptionCount: 1,
			expiredOperationalExceptionCount: 0,
			legacyUnclassifiedOpenWorkCount: 0,
		});
	});
});
