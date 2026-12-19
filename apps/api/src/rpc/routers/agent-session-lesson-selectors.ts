import {
	LessonTriggersSchema,
	type AgentLessonEntry,
	type AgentSessionLesson,
	type GetAgentSessionLessonsResult,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import type { ApprovedAgentLessonRow } from "@tedix/db/queries/memory-graph/agent-lesson-statements";
import { isMinedLesson } from "../../services/lesson-delivery";
import {
	deliverableRules,
	facetOf,
	facetsIn,
	renderRules,
} from "../../services/lesson-rules";
import {
	ANY_LESSON_SCOPE,
	evidenceOfLesson,
	lessonFeed,
	lessonLearnedFrom,
	lessonScope,
	normalizeHarness,
	normalizeRepo,
} from "./agent-session-lesson-metadata";

/** Per-lesson text cap, so one long fact cannot take the whole budget. */
const LESSON_TEXT_LIMIT = 600;
/** Bytes a rendered lesson line adds beyond its text (id, separators). */
const LINE_OVERHEAD = 16;
/** The miner's answer-style subject (`lesson-map` SUBJECTS). */
const ANSWER_TOPIC = "communication";

type SessionScope = { harness: string; repo?: string };

/** A scope repo is a slug (`tedix`) or a path (`tedix-hq/tedix`). */
function repoMatches(tag: string, repo: string): boolean {
	const a = normalizeRepo(tag);
	const b = normalizeRepo(repo);
	return a === b || b.endsWith(`/${a}`) || a.endsWith(`/${b}`);
}

function scopeMatches(
	scope: AgentSessionLesson["scope"],
	session: SessionScope,
): boolean {
	return (
		(scope.repo === ANY_LESSON_SCOPE ||
			(!!session.repo && repoMatches(scope.repo, session.repo))) &&
		(scope.harness === ANY_LESSON_SCOPE ||
			normalizeHarness(scope.harness) === session.harness)
	);
}

function words(value: string): Set<string> {
	return new Set(
		value
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter((word) => word.length >= 3),
	);
}

function capLessonText(text: string): string {
	return text.length > LESSON_TEXT_LIMIT
		? `${text.slice(0, LESSON_TEXT_LIMIT - 1)}…`
		: text;
}

function lessonText(row: ApprovedAgentLessonRow): string {
	return capLessonText(row.content.replace(/\s+/g, " ").trim());
}

/**
 * Render all rules for a standing lesson or when no subjects are named;
 * otherwise render only rules on the named subjects. Null means no stored rules.
 */
function selectedRules(
	row: ApprovedAgentLessonRow,
	hints: ReadonlySet<string>,
): { text: string; keys: string[]; matches: number } | null {
	if (!isMinedLesson(row.metadata)) return null;
	const rules = deliverableRules(row.metadata);
	if (!rules) return null;
	const whole = lessonFeed(row.metadata)?.hoisted === true || hints.size === 0;
	const matching = rules.filter((rule) => hints.has(facetOf(rule.key)));
	const chosen = whole ? rules : matching;
	const header = row.content.split("\n")[0]!.trim();
	return {
		text: capLessonText(renderRules(header, chosen)),
		keys: chosen.map((rule) => rule.key),
		matches: matching.length,
	};
}

/** Filter and rank approved lessons, then fit them to the session's byte budget. */
export function selectSessionLessons(
	rows: ApprovedAgentLessonRow[],
	session: SessionScope & { topics?: string[]; budgetBytes: number },
): Omit<GetAgentSessionLessonsResult, "organizationId"> & {
	/** Rule keys delivered per lesson id, for the delivery log. */
	ruleKeys: Record<string, string[]>;
} {
	const sessionScope = {
		...session,
		harness: normalizeHarness(session.harness),
	};
	const topicWords = new Set(
		(session.topics ?? []).flatMap((topic) => [...words(topic)]),
	);
	// Subject keys the branch words name (`git.push`, `deploy.release`).
	const hints = new Set(facetsIn((session.topics ?? []).join(" ")));
	const ruleKeys: Record<string, string[]> = {};
	const scored: Array<{ lesson: AgentSessionLesson; score: number }> = [];
	for (const row of rows) {
		const scope = lessonScope(row.metadata);
		if (!scopeMatches(scope, sessionScope)) continue;
		const keyed = selectedRules(row, hints);
		if (keyed && keyed.keys.length === 0) continue;
		if (keyed) ruleKeys[row.id] = keyed.keys;
		const text = keyed?.text ?? lessonText(row);
		const lessonWords = words(
			`${scope.topic === ANY_LESSON_SCOPE ? "" : scope.topic} ${text}`,
		);
		const overlap = [...topicWords].filter((word) =>
			lessonWords.has(word),
		).length;
		scored.push({
			score:
				(scope.repo !== ANY_LESSON_SCOPE ? 2 : 0) +
				(scope.harness !== ANY_LESSON_SCOPE ? 1 : 0) +
				Math.min(overlap, 3) +
				Math.min(keyed?.matches ?? 0, 3) +
				// A core rule (naming, shipping) must survive a crowded budget.
				(row.priority === "core" ? 4 : 0) +
				// A person's standing preferences apply to every session: first.
				(lessonFeed(row.metadata)?.hoisted === true ? 10 : 0) +
				// How to answer shapes every reply: next after standing ones.
				(scope.topic === ANSWER_TOPIC ? 6 : 0) +
				// A written or person-reviewed rule outranks a mined one of the same reach.
				(isMinedLesson(row.metadata) ? 0 : 2) +
				row.confidence,
			lesson: {
				id: row.id,
				shortId: row.id.slice(0, 8),
				text,
				scope,
				updatedAt: row.updatedAt,
				learned: isMinedLesson(row.metadata),
				supportCount: evidenceOfLesson(row.metadata)?.supportCount,
			},
		});
	}
	scored.sort((a, b) => b.score - a.score);
	const encoder = new TextEncoder();
	const lessons: AgentSessionLesson[] = [];
	let used = 0;
	for (const { lesson } of scored) {
		const bytes = encoder.encode(lesson.text).length + LINE_OVERHEAD;
		if (used + bytes > session.budgetBytes) continue;
		used += bytes;
		lessons.push(lesson);
	}
	return {
		lessons,
		matched: scored.length,
		truncated: lessons.length < scored.length,
		ruleKeys,
	};
}

/** Return full text and triggers for eligible catalog entries in query order. */
export function selectCatalogLessons(
	rows: ApprovedAgentLessonRow[],
	session: SessionScope,
): AgentSessionLesson[] {
	const sessionScope = {
		...session,
		harness: normalizeHarness(session.harness),
	};
	return rows.flatMap((row) => {
		const scope = lessonScope(row.metadata);
		if (!scopeMatches(scope, sessionScope)) return [];
		const triggers = LessonTriggersSchema.safeParse(
			lessonFeed(row.metadata)?.triggers,
		);
		return [
			{
				id: row.id,
				shortId: row.id.slice(0, 8),
				text: row.content,
				scope,
				updatedAt: row.updatedAt,
				learned: isMinedLesson(row.metadata),
				supportCount: evidenceOfLesson(row.metadata)?.supportCount,
				...(triggers.success ? { triggers: triggers.data } : {}),
			},
		];
	});
}

/** Select the newest notebook entries and summarize their sources. */
export function selectNotebookLessons(
	rows: ApprovedAgentLessonRow[],
	viewerUserId: string | null,
	limit: number,
): AgentLessonEntry[] {
	const addedAt = (row: ApprovedAgentLessonRow) =>
		row.createdAt ?? row.updatedAt ?? "";
	return [...rows]
		.sort((a, b) => addedAt(b).localeCompare(addedAt(a)))
		.slice(0, limit)
		.map((row) => {
			const feed = lessonFeed(row.metadata);
			return {
				id: row.id,
				text: lessonText(row),
				addedAt: row.createdAt ?? row.updatedAt,
				learnedFrom: lessonLearnedFrom(row.metadata, viewerUserId),
				evidence: evidenceOfLesson(row.metadata),
				fromCallerFeedback:
					feed?.ownerUserId === viewerUserId &&
					feed.producer === "session-feedback",
			};
		});
}
