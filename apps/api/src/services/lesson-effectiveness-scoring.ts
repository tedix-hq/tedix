import type {
	GetLessonEffectivenessResult,
	LessonEffectivenessArm,
	LessonEffectivenessEntry,
	LessonEffectivenessVerdict,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { HOLDOUT_PERCENT } from "@tedix/api-contract/utils/lesson-holdout";
import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import { DECISION_CAPTURE_LEARNING_SURFACE } from "./decision-learning-signal";
import {
	correctionSubjects,
	LESSON_DELIVERY_SURFACE,
	measuredLessonsOf,
} from "./lesson-delivery";

/** Exposure a lesson needs before it gets a verdict. */
const MIN_DELIVERED_SESSIONS = 20;
const MIN_HOLDOUT_SESSIONS = 4;

/** Monday (UTC) of the week of an ISO time, as YYYY-MM-DD. */
export function weekStart(iso: string): string {
	const day = new Date(iso);
	const monday = new Date(
		Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()),
	);
	monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
	return monday.toISOString().slice(0, 10);
}

interface Counter {
	sessions: number;
	corrections: number;
}
const counter = (): Counter => ({ sessions: 0, corrections: 0 });
const arm = (c: Counter): LessonEffectivenessArm => ({
	sessions: c.sessions,
	corrections: c.corrections,
	rate: c.sessions
		? Math.round((c.corrections / c.sessions) * 1e4) / 1e4
		: null,
});

interface Exposure {
	holdout: boolean;
	firstAt: string;
	lessons: Map<string, { id: string; firstAt: string; subjects: string[] }>;
}

function verdictOf(
	delivered: LessonEffectivenessArm,
	holdout: LessonEffectivenessArm,
): LessonEffectivenessVerdict {
	if (
		delivered.sessions < MIN_DELIVERED_SESSIONS ||
		holdout.sessions < MIN_HOLDOUT_SESSIONS ||
		delivered.rate === null ||
		holdout.rate === null
	)
		return "insufficient";
	return delivered.rate < holdout.rate ? "helps" : "no_better";
}

/**
 * Compare corrections after delivery in learned-lesson and holdout sessions.
 * Overall and weekly counts include all corrections after the first delivery;
 * per-lesson counts match the lesson's subjects after its own first delivery.
 */
export function summarizeLessonEffectiveness(input: {
	deliveries: LearningInteractionEventRow[];
	decisions: LearningInteractionEventRow[];
	/** Current lesson id per topic key, when known. */
	current?: ReadonlyMap<string, string>;
	/** For retirement, team topics count only answers given in Tedix OS. */
	teamLessonTopics?: ReadonlySet<string>;
	lessonLimit?: number;
}): Omit<
	GetLessonEffectivenessResult,
	"organizationId" | "since" | "truncated"
> {
	const sessions = new Map<string, Exposure>();
	for (const row of input.deliveries) {
		if (row.surface !== LESSON_DELIVERY_SURFACE || !row.threadId) continue;
		const measured = measuredLessonsOf(row.metadata);
		// Only sessions where learned lessons were in play compare the arms.
		if (measured.length === 0) continue;
		const session = sessions.get(row.threadId) ?? {
			holdout: asRecord(row.metadata)?.holdout === true,
			firstAt: row.occurredAt,
			lessons: new Map(),
		};
		if (row.occurredAt < session.firstAt) session.firstAt = row.occurredAt;
		for (const lesson of measured) {
			const seen = session.lessons.get(lesson.topicKey);
			if (!seen || row.occurredAt < seen.firstAt)
				session.lessons.set(lesson.topicKey, {
					id: lesson.id,
					firstAt: row.occurredAt,
					subjects: lesson.subjects,
				});
		}
		sessions.set(row.threadId, session);
	}
	const corrections = new Map<
		string,
		Array<{ at: string; subjects: string[]; answeredInTedixOs: boolean }>
	>();
	for (const row of input.decisions) {
		if (row.surface !== DECISION_CAPTURE_LEARNING_SURFACE || !row.threadId)
			continue;
		if (!sessions.has(row.threadId)) continue;
		const subjects = correctionSubjects(row);
		if (!subjects) continue;
		const list = corrections.get(row.threadId) ?? [];
		const metadata = asRecord(row.metadata);
		list.push({
			at: row.occurredAt,
			subjects,
			answeredInTedixOs:
				metadata?.serverObserved === true &&
				metadata.answeredInTedixOs === true,
		});
		corrections.set(row.threadId, list);
	}

	const overall = { delivered: counter(), holdout: counter() };
	const weeks = new Map<string, { delivered: Counter; holdout: Counter }>();
	const lessons = new Map<
		string,
		{ id: string; subjects: Set<string>; delivered: Counter; holdout: Counter }
	>();
	for (const [sessionId, session] of sessions) {
		const side = session.holdout ? "holdout" : "delivered";
		const after = (corrections.get(sessionId) ?? []).filter(
			(c) => c.at >= session.firstAt,
		);
		overall[side].sessions++;
		overall[side].corrections += after.length;
		const week = weekStart(session.firstAt);
		const bucket = weeks.get(week) ?? {
			delivered: counter(),
			holdout: counter(),
		};
		bucket[side].sessions++;
		bucket[side].corrections += after.length;
		weeks.set(week, bucket);
		for (const [topicKey, exposure] of session.lessons) {
			const entry = lessons.get(topicKey) ?? {
				id: exposure.id,
				subjects: new Set<string>(),
				delivered: counter(),
				holdout: counter(),
			};
			for (const subject of exposure.subjects) entry.subjects.add(subject);
			entry[side].sessions++;
			const requiresTedixOsAnswer = input.teamLessonTopics?.has(topicKey);
			entry[side].corrections += after.filter(
				(c) =>
					(!requiresTedixOsAnswer || c.answeredInTedixOs) &&
					c.at >= exposure.firstAt &&
					c.subjects.some((subject) => exposure.subjects.includes(subject)),
			).length;
			lessons.set(topicKey, entry);
		}
	}

	const entries: LessonEffectivenessEntry[] = [...lessons]
		.map(([topicKey, entry]) => {
			const delivered = arm(entry.delivered);
			const holdout = arm(entry.holdout);
			const lessonId = input.current
				? (input.current.get(topicKey) ?? null)
				: entry.id;
			return {
				topicKey,
				lessonId,
				shortId: lessonId ? lessonId.slice(0, 8) : null,
				subjects: [...entry.subjects].sort(),
				delivered,
				holdout,
				verdict: verdictOf(delivered, holdout),
			};
		})
		.sort(
			(a, b) =>
				b.delivered.sessions - a.delivered.sessions ||
				a.topicKey.localeCompare(b.topicKey),
		);
	return {
		holdoutPercent: HOLDOUT_PERCENT,
		overall: {
			delivered: arm(overall.delivered),
			holdout: arm(overall.holdout),
		},
		weeks: [...weeks]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([week, bucket]) => ({
				weekStart: week,
				delivered: arm(bucket.delivered),
				holdout: arm(bucket.holdout),
			})),
		lessons: entries.slice(0, input.lessonLimit ?? entries.length),
	};
}
