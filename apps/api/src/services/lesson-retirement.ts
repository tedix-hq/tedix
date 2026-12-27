import { LESSON_RETIREMENT_EVENT_PREFIX } from "@tedix/api-contract/schemas/learning-feedback";
import { AGENT_LESSON_TOPIC_PREFIX } from "@tedix/api-contract/schemas/agent-session-lessons";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { DbClient } from "@tedix/db/client";
import {
	listLearningInteractionsForReflection,
	recordLearningInteractionsBatch,
} from "@tedix/db/queries/learning-interactions";
import { updateFact } from "@tedix/db/queries/memory-graph/facts";
import { listCurrentLearningFeedLessons } from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import { toJsonRecord } from "@tedix/db/utils/json";
import { DECISION_CAPTURE_LEARNING_SURFACE } from "./decision-learning-signal";
import { isReplaceableLesson } from "./learning-feed-lessons";
import { isMinedLesson, LESSON_DELIVERY_SURFACE } from "./lesson-delivery";
import {
	summarizeLessonEffectiveness,
	weekStart,
} from "./lesson-effectiveness-scoring";
import { backgroundOrganizationMemoryRecorder } from "./organization-memory-binding";

const LESSON_RETIREMENT_SURFACE = "lesson_retirement";
const MIN_DELIVERED_CORRECTIONS = 3;
const DECAY_FACTOR = 0.8;
const MIN_CONFIDENCE = 0.1;
/** Weeks judged unhelpful (within STRIKE_DAYS) before a lesson is archived. */
const ARCHIVE_STRIKES = 3;
const STRIKE_DAYS = 56;
const RETIREMENT_WINDOW_DAYS = 28;
const READ_LIMIT = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PRODUCER = "learning-feed";

export interface RetirementResult {
	evaluated: number;
	decayed: number;
	archived: number;
}

/** The miner's own unreviewed, non-core lesson: the only kind retired here. */
function retirable(row: {
	reviewStatus: string | null;
	metadata: unknown;
	priority?: string | null;
}): boolean {
	return (
		isMinedLesson(row.metadata) &&
		isReplaceableLesson(row) &&
		row.priority !== "core"
	);
}

function lessonOwner(metadata: unknown): string | null {
	const owner = asRecord(asRecord(metadata)?.learningFeed)?.ownerUserId;
	return typeof owner === "string" && owner ? owner : null;
}

/**
 * Nightly: decay, then archive, learned lessons that do not reduce
 * corrections on their subject. A strike requires a verdict with enough
 * sessions in both arms and at least MIN_DELIVERED_CORRECTIONS. Each lesson
 * can get one strike per week and is archived at ARCHIVE_STRIKES.
 */
export async function retireIneffectiveLessons(
	db: DbClient,
	{ orgId, now = new Date() }: { orgId: string; now?: Date },
): Promise<RetirementResult> {
	const result: RetirementResult = { evaluated: 0, decayed: 0, archived: 0 };
	const since = new Date(
		now.getTime() - RETIREMENT_WINDOW_DAYS * DAY_MS,
	).toISOString();
	const read = (
		surface: string,
		from: string,
		legacyServiceActorId?: string,
		answeredInTedixOs?: true,
	) =>
		listLearningInteractionsForReflection(db, {
			organizationId: orgId,
			surfaces: [surface],
			since: from,
			limit: READ_LIMIT,
			serverObserved: { legacyServiceActorId },
			answeredInTedixOs,
		});
	const deliveries = await read(LESSON_DELIVERY_SURFACE, since);
	if (deliveries.length === 0) return result;
	// Only answers given in Tedix OS judge a team lesson. They have a read of
	// their own, so others cannot push them out of it.
	const [decisions, teamDecisions, current] = await Promise.all([
		read(DECISION_CAPTURE_LEARNING_SURFACE, since),
		read(DECISION_CAPTURE_LEARNING_SURFACE, since, undefined, true),
		listCurrentLearningFeedLessons(
			db,
			{ organizationId: orgId },
			AGENT_LESSON_TOPIC_PREFIX,
			undefined,
			undefined,
			true,
		),
	]);
	const teamLessonTopics = new Set(
		current.flatMap((row) =>
			row.topicKey && lessonOwner(row.metadata) === null ? [row.topicKey] : [],
		),
	);
	const judge = (answers: typeof decisions, team: boolean) =>
		summarizeLessonEffectiveness({
			deliveries,
			decisions: answers,
		}).lessons.filter(
			(lesson) => teamLessonTopics.has(lesson.topicKey) === team,
		);
	const candidates = [
		...judge(teamDecisions, true),
		...judge(decisions, false),
	].filter((lesson) => {
		if (lesson.verdict === "insufficient") return false;
		result.evaluated++;
		return (
			lesson.verdict === "no_better" &&
			lesson.delivered.corrections >= MIN_DELIVERED_CORRECTIONS
		);
	});
	if (candidates.length === 0) return result;

	const strikeLog = await read(
		LESSON_RETIREMENT_SURFACE,
		new Date(now.getTime() - STRIKE_DAYS * DAY_MS).toISOString(),
		// Earlier strikes used the service identity without an observation marker.
		PRODUCER,
	);
	const week = weekStart(now.toISOString());
	for (const lesson of candidates) {
		const facts = current.filter(
			(row) => row.topicKey === lesson.topicKey && retirable(row),
		);
		if (facts.length === 0) continue;
		const strikes =
			new Set(
				strikeLog
					.filter((row) => asRecord(row.metadata)?.topicKey === lesson.topicKey)
					.map((row) => weekStart(row.occurredAt)),
			).size + 1;
		const action = strikes >= ARCHIVE_STRIKES ? "archive" : "decay";
		const owner = lessonOwner(facts[0]!.metadata);
		const stats = {
			delivered: lesson.delivered,
			holdout: lesson.holdout,
			subjects: lesson.subjects,
		};
		// The log row is the once-a-week fence: a repeat run this week is a no-op.
		const { recorded } = await recordLearningInteractionsBatch(db, [
			{
				organizationId: orgId,
				actorType: "service",
				actorId: PRODUCER,
				tediId: null,
				clientEventId:
					`${LESSON_RETIREMENT_EVENT_PREFIX}${week}:${lesson.topicKey}`.slice(
						0,
						400,
					),
				signalClass: "lifecycle",
				eventKind: "rejected",
				scopeKind: owner ? "personal" : "organization",
				scopeId: owner ?? orgId,
				surface: LESSON_RETIREMENT_SURFACE,
				targetType: "lesson_topic",
				targetId: lesson.topicKey,
				metadata: toJsonRecord({
					serverObserved: true,
					schema: "tedix.lesson-retirement.v1",
					topicKey: lesson.topicKey,
					factIds: facts.map((fact) => fact.id),
					action,
					strikes,
					...stats,
				}),
				occurredAt: now.toISOString(),
			},
		]);
		if (recorded === 0) continue;
		for (const fact of facts) {
			const meta = asRecord(fact.metadata);
			const feed = asRecord(meta?.learningFeed);
			const effectiveness = {
				evaluatedAt: now.toISOString(),
				action,
				strikes,
				...stats,
			};
			// A person may have reviewed the lesson since it was read; that stands.
			let changed: boolean;
			if (action === "archive") {
				changed = await updateFact(
					db,
					{ organizationId: orgId },
					fact.id,
					{
						archivedAt: now.toISOString(),
						metadata: toJsonRecord({
							...meta,
							learningFeed: {
								...feed,
								effectiveness,
								// Settled: its decisions and rules are not learned again.
								retired: {
									at: now.toISOString(),
									reason: `Corrections on its subject were no lower with it than without it in ${strikes} weeks`,
								},
							},
						}),
					},
					backgroundOrganizationMemoryRecorder(
						db,
						"lesson-effectiveness",
						"update",
					),
					fact,
				);
				if (changed) result.archived++;
			} else {
				changed = await updateFact(
					db,
					{ organizationId: orgId },
					fact.id,
					{
						confidence: Math.max(
							MIN_CONFIDENCE,
							Math.round((fact.confidence ?? 0.5) * DECAY_FACTOR * 1000) / 1000,
						),
						metadata: toJsonRecord({
							...meta,
							learningFeed: { ...feed, effectiveness },
						}),
					},
					undefined,
					fact,
				);
				if (changed) result.decayed++;
			}
			if (!changed) continue;
			console.log(
				`[lesson-effectiveness] ${action} ${fact.id} (${lesson.topicKey}): delivered ${lesson.delivered.corrections}/${lesson.delivered.sessions}, holdout ${lesson.holdout.corrections}/${lesson.holdout.sessions}, strike ${strikes}`,
			);
		}
	}
	return result;
}
