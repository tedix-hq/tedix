import { DEFAULT_DECK_ROUTING } from "@tedix/api-contract/schemas/os-decision-deck";
import { buildDeadlineDecisionCandidates } from "@tedix/db/queries/work-items/deadline-decisions";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import { projects, workItems } from "@tedix/db/schema-pg/tables/work";
import { workInteractions } from "@tedix/db/schema-pg/tables/work-interactions";
import { migratedCoreFixture } from "../../test/core-postgres";
import { describe, expect, it } from "vite-plus/test";
import { materializeDeadlineDecisions } from "./deadline-decisions";
const orgId = "00000000-0000-4000-8000-000000000001";
const now = new Date("2026-10-19T15:00:00Z");
describe("deadline decision producer", () => {
	it("matches the old selection and card content in range and finds qualifying Work beyond the old page cap", async () => {
		const { db, engine } = await migratedCoreFixture();
		await engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Example', 'example'), ('other', 'Other', 'other')",
			[orgId],
		);
		await db.insert(organizationMembers).values({
			id: "member",
			organizationId: orgId,
			userId: "ada",
			email: "ada@acme.test",
			role: "owner",
			status: "active",
		});
		await db.insert(projects).values({
			orgId,
			id: "orchard",
			key: "orchard",
			name: "Orchard",
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
		});
		const base = {
			orgId,
			title:
				"Ada takes the orchard review live for Cedar, Birch and Maple with daily checks",
			createdAt: now.toISOString(),
			accountableOwnerType: "user" as const,
			accountableOwnerId: "ada",
			deadline: "2026-10-20",
			admissionSpecRevision: "test",
		};
		const dateOnlyId = "00000000-0000-4000-8000-000000000002";
		await db.insert(workItems).values([
			{ ...base, id: dateOnlyId, projectId: "orchard" },
			{ ...base, id: "other-owner", accountableOwnerId: "other" },
			{ ...base, id: "other-org", orgId: "other" },
			{ ...base, id: "not-a-person", accountableOwnerType: "tedi" },
			{ ...base, id: "far", deadline: "2026-11-20" },
			{
				...base,
				id: "invalid",
				deadline: "8 minutes after start",
				dueDate: base.deadline,
			},
			{ ...base, id: "overdue-day", deadline: "2026-10-17" },
			{ ...base, id: "outside-day", deadline: "2026-10-21" },
			{ ...base, id: "lower-bound", deadline: "2026-10-17T15:00:00Z" },
			{
				...base,
				id: "offset-upper-bound",
				deadline: "2026-10-21T16:00:00.0009+01:00",
			},
			{
				...base,
				id: "after-upper-bound",
				deadline: "2026-10-21T15:00:00.001Z",
			},
			{
				...base,
				id: "due-date",
				disposition: "accepted",
				deadline: null,
				dueDate: base.deadline,
			},
			{ ...base, id: "done", disposition: "completed" },
			{
				...base,
				id: "does-it-herself",
				executorType: "human",
				executorId: "human",
			},
			{
				...base,
				id: "human-decision",
				executorType: "human",
				executorId: "human",
				metadata: { deadlineDecision: {} },
			},
			{
				...base,
				id: "human-false",
				executorType: "human",
				executorId: "human",
				metadata: { deadlineDecision: false },
			},
		]);
		await db.insert(workItems).values([
			{ ...base, id: "review", reviewOfWorkItemId: "far" },
			{ ...base, id: "fix", metadata: { reviewStep: "fix" } },
			{ ...base, id: "check", metadata: { reviewStep: "check" } },
		]);
		await db.insert(workItems).values({
			...base,
			id: "no-source-deadline",
			deadline: null,
			dueDate: null,
		});
		const owner = { orgId, userId: "ada" };
		for (const projectId of [undefined, "orchard"]) {
			const previous = await listWorkItemsPage(db, {
				orgId,
				accountableOwnerId: owner.userId,
				projectId,
				limit: 100,
			});
			const legacy = previous.data.flatMap((work) => {
				const deadline = work.deadline ?? work.dueDate;
				if (
					work.reviewOfWorkItemId ||
					work.metadata?.reviewStep === "check" ||
					work.metadata?.reviewStep === "fix" ||
					work.accountableOwnerType !== "user" ||
					(work.executorType === "human" && !work.metadata?.deadlineDecision) ||
					!deadline ||
					!["proposed", "accepted"].includes(work.disposition)
				)
					return [];
				const dueAt =
					deadline.length === 10 ? `${deadline}T23:59:59Z` : deadline;
				const distance = Math.abs(Date.parse(dueAt) - now.getTime());
				return distance <= DEFAULT_DECK_ROUTING.deadlineWindowHours * 3_600_000
					? [{ id: work.id, deadline, dueAt }]
					: [];
			});
			const candidates = await buildDeadlineDecisionCandidates(
				db,
				{ ...owner, projectId },
				now,
			);
			expect(
				candidates.map(({ id, deadline, dueAt }) => ({ id, deadline, dueAt })),
			).toEqual(legacy);
			expect(legacy).toHaveLength(projectId ? 1 : 6);
		}

		await createWorkInteraction(db, {
			id: "00000000-0000-4000-8000-000000000003",
			orgId,
			workItemId: "due-date",
			kind: "question",
			subject: "Manually prepared deadline card",
			prompt: "Review this task.",
			targetType: "user",
			targetId: owner.userId,
			creator: { type: "system", id: "tedix" },
			metadata: {
				source: "deadline-decisions",
				deadlineKey: `due-date:${base.deadline}`,
			},
			now: now.toISOString(),
		});
		// A matching task older than the previous 1,000-row scan still gets a card.
		await engine.query(
			`INSERT INTO work_items
			 (id, org_id, title, accountable_owner_type, accountable_owner_id, admission_spec_revision, created_at)
			 SELECT 'newer-' || n, $1, 'Unrelated Work', 'user', 'ada', 'test', '2026-10-20T00:00:00Z'
			 FROM generate_series(1, 1000) AS n`,
			[orgId],
		);
		expect(await materializeDeadlineDecisions(db, owner, now)).toEqual({
			created: 5,
			scanned: 5,
			hasMore: false,
		});
		expect(await materializeDeadlineDecisions(db, owner, now)).toEqual({
			created: 0,
			scanned: 0,
			hasMore: false,
		});
		const cards = await db.select().from(workInteractions);
		expect(cards).toHaveLength(6);
		const card = cards.find((row) => row.workItemId === dateOnlyId);
		expect(card).toMatchObject({
			id: "9bb20ce8-2e09-4b0f-8a82-27f40ff80e88",
			creatorType: "system",
			targetId: "ada",
			subject: base.title,
			prompt: `${base.title}\n\nOpen task: /work/items/${dateOnlyId}`,
			dueAt: "2026-10-20T23:59:59Z",
		});
		expect(card?.metadata).toMatchObject({
			deadlineKey: `${dateOnlyId}:2026-10-20`,
			decisionDeck: {
				classId: "deadline.owner",
				whyNow: "You own this task, due 2026-10-20.",
			},
		});
	});
});
