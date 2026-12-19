import {
	AGENT_LESSON_TOPIC_PREFIX,
	type GetLessonEffectivenessResult,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import { listLearningInteractions } from "@tedix/db/queries/learning-interactions";
import { listApprovedAgentLessons } from "@tedix/db/queries/memory-graph/agent-lessons";
import type { BaseContext } from "../rpc/orpc";
import { DECISION_CAPTURE_LEARNING_SURFACE } from "./decision-learning-signal";
import { observedLearningActor } from "./learning-interaction-recorder";
import { LESSON_DELIVERY_SURFACE } from "./lesson-delivery";
import { summarizeLessonEffectiveness } from "./lesson-effectiveness-scoring";

const READ_LIMIT = 3000;
const LESSONS_SHOWN = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The caller's view (`get_lesson_effectiveness`): org-wide events plus the
 * caller's own personal ones, the same fence as every learning read.
 */
export async function readLessonEffectiveness(
	context: Pick<
		BaseContext,
		| "db"
		| "authType"
		| "user"
		| "tediId"
		| "descopeUserId"
		| "serviceAccount"
		| "apiKey"
	>,
	organizationId: string,
	weeks: number,
	now: Date = new Date(),
): Promise<GetLessonEffectivenessResult> {
	const actor = observedLearningActor(context);
	const viewer = actor.actorType === "user" ? actor.actorId : null;
	const since = new Date(now.getTime() - weeks * 7 * DAY_MS).toISOString();
	const read = (surface: string) =>
		listLearningInteractions(context.db, {
			organizationId,
			personalScopeId: viewer,
			surfaces: [surface],
			since,
			limit: READ_LIMIT,
		});
	const [deliveries, decisions, current] = await Promise.all([
		read(LESSON_DELIVERY_SURFACE),
		read(DECISION_CAPTURE_LEARNING_SURFACE),
		listApprovedAgentLessons(
			context.db,
			{ organizationId: organizationId },
			AGENT_LESSON_TOPIC_PREFIX,
			{ viewerUserId: viewer },
		),
	]);
	const currentByKey = new Map(
		current.flatMap((row) =>
			row.topicKey ? [[row.topicKey, row.id]] : [],
		) as Array<[string, string]>,
	);
	return {
		organizationId,
		since,
		...summarizeLessonEffectiveness({
			deliveries,
			decisions,
			current: currentByKey,
			lessonLimit: LESSONS_SHOWN,
		}),
		truncated:
			deliveries.length >= READ_LIMIT || decisions.length >= READ_LIMIT,
	};
}
