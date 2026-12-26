import { AGENT_LESSON_TOPIC_PREFIX } from "@tedix/api-contract/schemas/agent-session-lessons";
import {
	listLearningInteractionsForReflection,
	recordLearningInteractionsBatch,
} from "@tedix/db/queries/learning-interactions";
import { memoryFacts } from "@tedix/db/schema-pg/core";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { DECISION_CAPTURE_LEARNING_SURFACE } from "./decision-learning-signal";
import { LESSON_DELIVERY_SURFACE } from "./lesson-delivery";
import { retireIneffectiveLessons } from "./lesson-retirement";

vi.mock("./organization-memory-binding", () => ({
	backgroundOrganizationMemoryRecorder: () => undefined,
}));

it("scores only server observations and counts only Tedix strikes, preserving reviewed lessons", async () => {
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
	await db.insert(memoryFacts).values(lesson);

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
				measured: [{ id: lesson.id, topicKey, subjects: ["communication"] }],
			},
		})),
		...Array.from({ length: 4 }, (_, index) => ({
			...event,
			clientEventId: `decision-${index}`,
			threadId: `session-${index}`,
			eventKind: "answered" as const,
			surface: DECISION_CAPTURE_LEARNING_SURFACE,
			occurredAt: "2026-12-10T11:00:00.000Z",
			metadata: { serverObserved: index < 3, replyClass: "plain-english" },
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
	await expect(retireIneffectiveLessons(db, { orgId, now })).resolves.toEqual({
		evaluated: 1,
		decayed: 1,
		archived: 0,
	});
	const [strike] = await listLearningInteractionsForReflection(db, {
		organizationId: orgId,
		surfaces: ["lesson_retirement"],
		since: now.toISOString(),
		limit: 1,
	});
	expect(strike?.metadata).toMatchObject({
		serverObserved: true,
		strikes: 2,
		delivered: { sessions: 20, corrections: 3, rate: 0.15 },
		holdout: { sessions: 4, corrections: 0, rate: 0 },
	});
	await expect(retireIneffectiveLessons(db, { orgId, now })).resolves.toEqual({
		evaluated: 1,
		decayed: 0,
		archived: 0,
	});
	const nextWeek = new Date("2026-12-21T10:00:00.000Z");
	await expect(
		retireIneffectiveLessons(db, { orgId, now: nextWeek }),
	).resolves.toEqual({
		evaluated: 1,
		decayed: 0,
		archived: 1,
	});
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
