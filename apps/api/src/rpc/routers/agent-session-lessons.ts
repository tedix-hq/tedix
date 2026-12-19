import {
	AGENT_LESSON_TOPIC_PREFIX,
	type AgentSessionLesson,
	type GetAgentSessionLessonsResult,
	type ListAgentLessonsResult,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import { isHoldoutSession } from "@tedix/api-contract/utils/lesson-holdout";
import { listApprovedAgentLessons } from "@tedix/db/queries/memory-graph/agent-lessons";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import {
	observedLearningActor,
	observedLearningEventId,
	recordObservedLearningInteraction,
} from "../../services/learning-interaction-recorder";
import {
	isMinedLesson,
	LESSON_DELIVERY_SURFACE,
	lessonDeliveryMetadata,
	lessonSubjects,
	type MeasuredLesson,
} from "../../services/lesson-delivery";
import type { BaseContext } from "../orpc";
import {
	normalizeHarness,
	normalizeRepo,
} from "./agent-session-lesson-metadata";
import {
	selectCatalogLessons,
	selectNotebookLessons,
	selectSessionLessons,
} from "./agent-session-lesson-selectors";

/** Deliver approved team lessons and, for named sessions, record the holdout experiment. */
export async function getSessionLessons(
	context: BaseContext,
	organizationId: string,
	input: {
		harness: string;
		repo?: string;
		topics?: string[];
		budgetBytes: number;
		sessionId?: string;
		catalog?: boolean;
		selectedLessonIds?: string[];
	},
): Promise<GetAgentSessionLessonsResult> {
	// The same server-derived identity the learning ledger records answers
	// under, so a user's personal lessons come back only to that user.
	const actor = observedLearningActor(context);
	const rows = await listApprovedAgentLessons(
		context.db,
		{ organizationId },
		AGENT_LESSON_TOPIC_PREFIX,
		{ viewerUserId: actor.actorType === "user" ? actor.actorId : null },
	);
	const { selectedLessonIds } = input;
	const candidates = selectedLessonIds
		? rows.filter((row) => selectedLessonIds.includes(row.id))
		: rows;
	if (input.catalog) {
		const lessons = selectCatalogLessons(candidates, input);
		await markRowsRead(
			context.db,
			organizationId,
			"lesson",
			lessons.map((lesson) => lesson.id),
		);
		return {
			organizationId,
			lessons,
			matched: lessons.length,
			truncated: rows.length >= 200,
		};
	}
	const selection = selectedLessonIds ? { ...input, topics: [] } : input;
	const { ruleKeys, ...selected } = selectSessionLessons(candidates, selection);
	if (selectedLessonIds)
		selected.lessons.sort(
			(a, b) =>
				selectedLessonIds.indexOf(a.id) - selectedLessonIds.indexOf(b.id),
		);
	const sessionId = input.sessionId?.toLowerCase();
	if (!sessionId) {
		await markRowsRead(
			context.db,
			organizationId,
			"lesson",
			selected.lessons.map((lesson) => lesson.id),
		);
		return { organizationId, ...selected };
	}
	// A holdout session gets every lesson except the miner's own.
	const holdout = await isHoldoutSession(sessionId);
	const withheld = holdout
		? selectSessionLessons(
				candidates.filter((row) => !isMinedLesson(row.metadata)),
				selection,
			)
		: null;
	const result = withheld
		? {
				lessons: withheld.lessons,
				matched: withheld.matched,
				truncated: withheld.truncated,
			}
		: selected;
	if (withheld && selectedLessonIds)
		withheld.lessons.sort(
			(a, b) =>
				selectedLessonIds.indexOf(a.id) - selectedLessonIds.indexOf(b.id),
		);
	// The learned lessons this session got, or (holdout) would have got.
	const byId = new Map(rows.map((row) => [row.id, row]));
	const measured: MeasuredLesson[] = selected.lessons.flatMap((lesson) => {
		const row = byId.get(lesson.id);
		if (!row || !isMinedLesson(row.metadata)) return [];
		return [
			{
				id: row.id,
				topicKey: row.topicKey ?? `fact:${row.id}`,
				subjects: lessonSubjects(row),
				...(ruleKeys[row.id] ? { keys: ruleKeys[row.id] } : {}),
			},
		];
	});
	const record = recordLessonDelivery(context, organizationId, {
		sessionId,
		harness: normalizeHarness(input.harness),
		repo: input.repo ? normalizeRepo(input.repo) : undefined,
		holdout,
		delivered: result.lessons,
		measured,
	});
	// Measurement never delays or fails the lessons themselves.
	if (context.waitUntil) context.waitUntil(record);
	else await record;
	await markRowsRead(
		context.db,
		organizationId,
		"lesson",
		result.lessons.map((lesson) => lesson.id),
	);
	return { organizationId, ...result, holdout };
}

/** List the caller's visible lessons and their sources for the "How you work" notebook. */
export async function listNotebookLessons(
	context: BaseContext,
	organizationId: string,
	limit: number,
): Promise<ListAgentLessonsResult> {
	const actor = observedLearningActor(context);
	const viewerUserId = actor.actorType === "user" ? actor.actorId : null;
	const rows = await listApprovedAgentLessons(
		context.db,
		{ organizationId },
		AGENT_LESSON_TOPIC_PREFIX,
		{ viewerUserId },
	);
	const lessons = selectNotebookLessons(rows, viewerUserId, limit);
	await markRowsRead(
		context.db,
		organizationId,
		"lesson",
		lessons.map((lesson) => lesson.id),
	);
	return { lessons };
}

/** One row per session and lesson set (fail-soft, see the recorder). */
async function recordLessonDelivery(
	context: BaseContext,
	organizationId: string,
	input: {
		sessionId: string;
		harness: string;
		repo?: string;
		holdout: boolean;
		delivered: AgentSessionLesson[];
		measured: MeasuredLesson[];
	},
): Promise<void> {
	try {
		await recordObservedLearningInteraction(context, {
			organizationId,
			clientEventId: await observedLearningEventId(
				"lesson-delivery",
				input.sessionId,
				input.holdout ? "holdout" : "delivered",
				input.delivered
					.map((lesson) => lesson.id)
					.sort()
					.join(","),
				input.measured
					.map((lesson) => lesson.id)
					.sort()
					.join(","),
			),
			signalClass: "lifecycle",
			eventKind: "delivered",
			surface: LESSON_DELIVERY_SURFACE,
			targetType: "agent_session",
			targetId: input.sessionId,
			threadId: input.sessionId,
			metadata: lessonDeliveryMetadata(input),
		});
	} catch (error) {
		console.warn("[lesson-delivery] record failed", {
			exception: safeExceptionTopology(error),
		});
	}
}
