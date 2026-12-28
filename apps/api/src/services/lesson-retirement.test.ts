import { AGENT_LESSON_TOPIC_PREFIX } from "@tedix/api-contract/schemas/agent-session-lessons";
import {
	listLearningInteractionsForReflection,
	recordLearningInteractionsBatch,
} from "@tedix/db/queries/learning-interactions";
import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import { memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import { eq, like } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { DECISION_CAPTURE_LEARNING_SURFACE } from "./decision-learning-signal";
import { LESSON_DELIVERY_SURFACE } from "./lesson-delivery";
import { retireIneffectiveLessons } from "./lesson-retirement";

vi.mock("@tedix/db/queries/learning-interactions", { spy: true });
vi.mock("./organization-memory-binding", () => ({
	backgroundOrganizationMemoryRecorder: () => undefined,
}));

it("keeps team lessons active after three weeks of unmarked corrections while counting marked and personal corrections", async () => {
	const { db } = await migratedCoreFixture();
	const orgId = "retirement-org";
	await seedCoreOrganizations(db, orgId);
	const topicKey = `${AGENT_LESSON_TOPIC_PREFIX}communication`;
	const lesson = {
		id: "mined-lesson",
		organizationId: orgId,
		topicKey,
		content: "Keep answers brief.",
		factType: "preference",
		memoryScope: "org",
		reviewStatus: "confirmed",
		metadata: { learningFeed: { autoConfirmed: true } },
	} as const;
	const [reviewed] = await db
		.insert(memoryFacts)
		.values({
			...lesson,
			id: "reviewed-lesson",
			metadata: {
				...lesson.metadata,
				memoryLifecycle: { lastReview: { decision: "confirm" } },
			},
		})
		.returning();
	const unmarkedTeamTopic = `${AGENT_LESSON_TOPIC_PREFIX}coding`;
	const personalTopic = `${unmarkedTeamTopic}:user:person`;
	const [unmarkedTeam, personal] = await db
		.insert(memoryFacts)
		.values([
			{
				...lesson,
				id: "unmarked-team-lesson",
				topicKey: unmarkedTeamTopic,
				content: "Keep code simple.",
			},
			{
				...lesson,
				id: "personal-lesson",
				topicKey: personalTopic,
				content: "Keep code simple.",
				metadata: {
					learningFeed: { autoConfirmed: true, ownerUserId: "person" },
				},
			},
		])
		.returning();
	await db.insert(memoryFacts).values(lesson);
	// Newer lessons that wait do not push the ones in use out of the run.
	await db.insert(memoryFacts).values(
		Array.from({ length: 500 }, (_, index) => ({
			...lesson,
			id: `waiting-${index}`,
			topicKey: `${topicKey}:waiting-${index}`,
			reviewStatus: "pending" as const,
			updatedAt: "2027-01-01T00:00:00.000Z",
			metadata: {},
		})),
	);

	const event = {
		organizationId: orgId,
		actorType: "user",
		actorId: "person",
		scopeKind: "organization",
		scopeId: orgId,
	} as const;
	await recordLearningInteractionsBatch(db, [
		...Array.from({ length: 25 }, (_, index) => ({
			...event,
			clientEventId: `delivery-${index}`,
			threadId: `session-${index}`,
			eventKind: "delivered" as const,
			surface: LESSON_DELIVERY_SURFACE,
			occurredAt: "2026-12-10T10:00:00.000Z",
			metadata: {
				serverObserved: index < 24,
				holdout: index >= 20 && index < 24,
				measured: [
					{ id: lesson.id, topicKey, subjects: ["communication"] },
					{
						id: unmarkedTeam!.id,
						topicKey: unmarkedTeamTopic,
						subjects: ["coding"],
					},
					{ id: personal!.id, topicKey: personalTopic, subjects: ["coding"] },
				],
			},
		})),
		...Array.from({ length: 4 }, (_, index) => ({
			...event,
			clientEventId: `decision-${index}`,
			threadId: `session-${index}`,
			eventKind: "answered" as const,
			surface: DECISION_CAPTURE_LEARNING_SURFACE,
			occurredAt: "2026-12-10T11:00:00.000Z",
			metadata: {
				serverObserved: index < 3,
				answeredInTedixOs: true,
				replyClass: "plain-english",
			},
		})),
		...Array.from({ length: 3 }, (_, index) => ({
			...event,
			clientEventId: `unmarked-decision-${index}`,
			threadId: `session-${index}`,
			eventKind: "answered" as const,
			surface: DECISION_CAPTURE_LEARNING_SURFACE,
			occurredAt: "2026-12-10T11:00:00.000Z",
			metadata: { serverObserved: true, replyClass: "simplify" },
		})),
		{
			...event,
			actorType: "service",
			actorId: "learning-feed",
			clientEventId: "legacy-strike",
			eventKind: "rejected",
			surface: "lesson_retirement",
			occurredAt: "2026-12-07T10:00:00.000Z",
			metadata: { topicKey, schema: "tedix.lesson-retirement.v1" },
		},
		{
			...event,
			clientEventId: "client-strike",
			eventKind: "rejected",
			surface: "lesson_retirement",
			occurredAt: "2026-11-30T10:00:00.000Z",
			metadata: { topicKey, serverObserved: false },
		},
	]);

	const now = new Date("2026-12-14T10:00:00.000Z");
	// An owner approves the lesson, or an agent proposes a change to it, after
	// the run read it: that stands.
	const review = { memoryLifecycle: { lastReview: { operation: "approve" } } };
	const proposed = {
		...lesson.metadata,
		managedRule: { proposal: { text: "Avoid get_org_usage in answers." } },
	};
	const setMetadata = (metadata: typeof memoryFacts.$inferInsert.metadata) =>
		db
			.update(memoryFacts)
			.set({ metadata })
			.where(eq(memoryFacts.id, lesson.id));
	const actual = await vi.importActual<
		typeof import("@tedix/db/queries/learning-interactions")
	>("@tedix/db/queries/learning-interactions");
	for (const scenario of [
		{ metadata: review },
		{ metadata: proposed },
		{ metadata: lesson.metadata, existingEvent: true },
	]) {
		vi.mocked(recordLearningInteractionsBatch).mockImplementationOnce(
			async (client, rows) => {
				await setMetadata(scenario.metadata);
				if (scenario.existingEvent) {
					await actual.recordLearningInteractionsBatch(
						client,
						rows.map((row) => ({ ...row, surface: "legacy" })),
					);
				}
				return actual.recordLearningInteractionsBatch(client, rows);
			},
		);
		await expect(retireIneffectiveLessons(db, { orgId, now })).resolves.toEqual(
			// The personal lesson still decays after the team lesson is skipped.
			{ evaluated: 3, decayed: 1, archived: 0 },
		);
		const [kept] = await db
			.select()
			.from(memoryFacts)
			.where(eq(memoryFacts.id, lesson.id));
		expect(kept?.metadata).toEqual(scenario.metadata);
		await setMetadata(lesson.metadata);
		await db
			.delete(learningInteractionEvents)
			.where(
				like(learningInteractionEvents.clientEventId, "lesson-retirement:%"),
			);
	}
	await expect(retireIneffectiveLessons(db, { orgId, now })).resolves.toEqual({
		evaluated: 3,
		decayed: 2,
		archived: 0,
	});
	const strikes = await listLearningInteractionsForReflection(db, {
		organizationId: orgId,
		surfaces: ["lesson_retirement"],
		since: now.toISOString(),
		limit: 3,
	});
	const strike = strikes.find((row) => row.targetId === topicKey);
	expect(strike?.metadata).toMatchObject({
		serverObserved: true,
		strikes: 2,
		delivered: { sessions: 20, corrections: 3, rate: 0.15 },
		holdout: { sessions: 4, corrections: 0, rate: 0 },
	});
	await expect(retireIneffectiveLessons(db, { orgId, now })).resolves.toEqual({
		evaluated: 3,
		decayed: 0,
		archived: 0,
	});
	const nextWeek = new Date("2026-12-21T10:00:00.000Z");
	await expect(
		retireIneffectiveLessons(db, { orgId, now: nextWeek }),
	).resolves.toEqual({
		evaluated: 3,
		decayed: 1,
		archived: 1,
	});
	const thirdWeek = new Date("2026-12-28T10:00:00.000Z");
	await expect(
		retireIneffectiveLessons(db, { orgId, now: thirdWeek }),
	).resolves.toEqual({ evaluated: 3, decayed: 0, archived: 1 });
	const [activeTeam] = await db
		.select()
		.from(memoryFacts)
		.where(eq(memoryFacts.id, unmarkedTeam!.id));
	expect(activeTeam).toEqual(unmarkedTeam);
	const [archivedPersonal] = await db
		.select()
		.from(memoryFacts)
		.where(eq(memoryFacts.id, personal!.id));
	expect(archivedPersonal?.archivedAt).toBe(thirdWeek.toISOString());
	const [unchanged] = await db
		.select()
		.from(memoryFacts)
		.where(eq(memoryFacts.id, "reviewed-lesson"));
	expect(unchanged).toEqual(reviewed);
	const [archived] = await db
		.select()
		.from(memoryFacts)
		.where(eq(memoryFacts.id, lesson.id));
	expect(archived?.archivedAt).toBe(nextWeek.toISOString());
});
