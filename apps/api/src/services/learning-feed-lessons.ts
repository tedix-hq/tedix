/**
 * Lesson drafting for the learning feed: groups decision events by scope and
 * words one lesson per group. Pure and deterministic; the mining run
 * (`learning-feed-miner.ts`) writes the lessons.
 */

import type { LessonEvidence } from "@tedix/api-contract/schemas/agent-session-lessons";
import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import { AUTO_REPLY_FOLLOW_CLASSES } from "@tedix/db/queries/work-items/reply-drafts";
import { AGENT_SESSION_IMPORT_LEARNING_SURFACE } from "./agent-session-decision-import";
import {
	DECISION_CAPTURE_LEARNING_SURFACE,
	learningScopeSlug,
} from "./decision-learning-signal";
import type { LessonRouting } from "./learning-feed-routing";

const ITEMS_PER_FACT = 5;
export const FACT_CHARS = 1500;
/** Shorter answers ("yes", "go on") teach only together with their question. */
const MIN_DECISION_CHARS = 24;
const MIN_DECISIONS_PER_FACT = 2;
const STRONG_KINDS = new Set(["edited", "manually_replaced"]);
/** Live decision capture and historic session imports teach alike. */
const DECISION_SURFACES = [
	DECISION_CAPTURE_LEARNING_SURFACE,
	AGENT_SESSION_IMPORT_LEARNING_SURFACE,
	"activity_feed",
];

export interface LearningFeedScope {
	repo: string;
	harness: string;
	topic: string;
}

/** Shape of `memory_facts.metadata.learningFeed` written by this miner. */
export interface LearningFeedFactMetadata {
	version: 1;
	/** `prefer_avoid` when a draft correction is included, else `decision`. */
	kind: "prefer_avoid" | "decision";
	scope: LearningFeedScope;
	evidenceEventIds: string[];
	/** Personal-scope ids (users) whose decisions the fact was learned from. */
	learnedFromUserIds: string[];
	/** The user a personal lesson belongs to; null for an org-wide lesson. */
	ownerUserId: string | null;
	/** How the owning tedi was chosen; absent when routing was not attempted. */
	routing?: LessonRouting;
	/** Active without review; the miner may supersede or archive it. */
	autoConfirmed?: true;
	evidence?: LessonEvidence;
	signalCounts: Record<string, number>;
	lastEventAt: string;
	/** Distiller version whose rules the content is; absent for quotes. */
	distilled?: number;
}

export type Meta = Record<string, unknown>;

export function rec(value: unknown): Meta {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Meta)
		: {};
}

export function text(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

export function clip(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

export function learningFeedTopicKey(
	scope: LearningFeedScope,
	ownerUserId: string | null = null,
): string {
	const base = `learning-feed:decision:${scope.repo}:${scope.harness}:${scope.topic}`;
	return ownerUserId ? `${base}:user:${ownerUserId}` : base;
}

/** The user whose decision this is, or null for a non-personal event. */
export function ownerOf(event: LearningInteractionEventRow): string | null {
	return event.scopeKind === "personal" && event.scopeId ? event.scopeId : null;
}

/** Whether a person gave this decision in Tedix OS themselves; set by the server. */
export function answeredInTedixOs(event: LearningInteractionEventRow): boolean {
	const meta = rec(event.metadata);
	return meta.serverObserved === true && meta.answeredInTedixOs === true;
}

export function groupKey(event: LearningInteractionEventRow): string {
	return learningFeedTopicKey(scopeOf(event), ownerOf(event));
}

export function scopeOf(event: LearningInteractionEventRow): LearningFeedScope {
	const scope = rec(rec(event.metadata).scope);
	// An imported session's topic is only its reply type (continue, question,
	// ...), and a person works the same way in either host: learn one lesson
	// per subject, the repository, so a rule is stated once.
	if (event.surface === AGENT_SESSION_IMPORT_LEARNING_SURFACE)
		return {
			repo: learningScopeSlug(text(scope.repo)),
			harness: "general",
			topic: "general",
		};
	return {
		repo: learningScopeSlug(text(scope.repo)),
		harness: learningScopeSlug(text(scope.harness)),
		topic: learningScopeSlug(text(scope.topic)),
	};
}

const PLAIN_YES =
	/^\s*(yes|yep|yeah|sure|ok(?:ay)?|do it|go ahead|approved?|confirmed|make it happen)\b/i;
const PLAIN_NO =
	/^\s*(no|nope|not now|not yet|don'?t|do not|stop|skip|cancel|hold off)\b/i;
const ASK_CHARS = 260;

/** The question the agent closed its turn with: the last line that asks one. */
function askedQuestion(tail: unknown): string | null {
	if (typeof tail !== "string") return null;
	const ask = tail
		.split(/\r?\n/)
		.map((line) => line.replace(/\s+/g, " ").trim())
		.findLast((line) => line.includes("?"));
	if (!ask) return null;
	return ask.length > ASK_CHARS ? `…${ask.slice(-(ASK_CHARS - 1))}` : ask;
}

/** One line of a lesson, or null when the event teaches nothing alone. */
function decisionLessonLine(
	event: LearningInteractionEventRow,
): { line: string; strong: boolean } | null {
	const meta = rec(event.metadata);
	const answer = text(meta.answer);
	if (!answer) return null;
	const question = text(rec(meta.question).tail);
	const context = rec(meta.decisionContext);
	const whyNow = text(context.whyNow);
	const waiting = text(context.costOfWaiting);
	const contextual =
		whyNow || waiting
			? ` Context: ${clip([whyNow, waiting].filter(Boolean).join("; "), 240)}.`
			: "";
	if (STRONG_KINDS.has(event.eventKind)) {
		const draft = text(rec(meta.draft).body);
		const avoid = draft ? ` Avoid: "${clip(draft, 200)}".` : "";
		return {
			line: `Prefer: "${clip(answer, 260)}".${avoid}${contextual}`,
			strong: true,
		};
	}
	if (
		["accepted", "rejected"].includes(event.eventKind) &&
		["os-decision-card", "os-outbound-card"].includes(text(meta.answerSource))
	) {
		const feedback = text(meta.feedbackText);
		return {
			line: `${event.eventKind === "accepted" ? "Approved this suggestion" : "Rejected this suggestion"}: "${clip(answer, 260)}".${feedback ? ` Feedback: "${clip(feedback, 260)}".` : ""}${contextual}`,
			strong: Boolean(feedback),
		};
	}
	if (event.eventKind !== "answered") return null;
	const replyClass = text(meta.replyClass);
	if (
		answer.length < MIN_DECISION_CHARS ||
		(AUTO_REPLY_FOLLOW_CLASSES as readonly string[]).includes(replyClass)
	) {
		// The reply says little; the question it answers holds the decision.
		const ask = askedQuestion(rec(meta.question).tail);
		if (!ask) return null;
		const said = ` (replied "${clip(answer, 80)}")`;
		if (PLAIN_NO.test(answer))
			return { line: `Declined: "${ask}"${said}.`, strong: false };
		if (PLAIN_YES.test(answer))
			return { line: `Approved: "${ask}"${said}.`, strong: false };
		// A short choice between offered options ("the second one first").
		if (answer.length >= MIN_DECISION_CHARS || !/\S\s+\S/.test(answer))
			return null;
		return {
			line: `Decided: "${answer}" (agent asked: "${ask}").`,
			strong: false,
		};
	}
	const asked = question ? ` (agent asked: "${clip(question, 160)}")` : "";
	return { line: `Decided: "${clip(answer, 260)}"${asked}.`, strong: false };
}

export interface DecisionLessonDraft {
	scope: LearningFeedScope;
	content: string;
	metadata: LearningFeedFactMetadata;
}

/**
 * Build one lesson per scope from events not already covered by a reviewed
 * fact. Pure: grouping, filtering and wording are deterministic.
 */
export function buildDecisionLessons(
	events: LearningInteractionEventRow[],
	coveredEventIds: ReadonlySet<string> = new Set(),
): DecisionLessonDraft[] {
	const groups = new Map<string, LearningInteractionEventRow[]>();
	for (const event of events) {
		if (!DECISION_SURFACES.includes(event.surface)) continue;
		if (coveredEventIds.has(event.id)) continue;
		const key = groupKey(event);
		groups.set(key, [...(groups.get(key) ?? []), event]);
	}
	const lessons: DecisionLessonDraft[] = [];
	for (const group of groups.values()) {
		const ordered = [...group].sort((a, b) =>
			b.occurredAt.localeCompare(a.occurredAt),
		);
		const scope = scopeOf(ordered[0]!);
		const signalCounts: Record<string, number> = {};
		for (const event of ordered)
			signalCounts[event.eventKind] = (signalCounts[event.eventKind] ?? 0) + 1;
		const lines: Array<{
			line: string;
			strong: boolean;
			event: LearningInteractionEventRow;
		}> = [];
		for (const event of ordered) {
			const lesson = decisionLessonLine(event);
			if (lesson) lines.push({ ...lesson, event });
		}
		const strong = lines.filter((l) => l.strong);
		if (strong.length === 0 && lines.length < MIN_DECISIONS_PER_FACT) continue;
		// Corrections first: they are the strongest signal.
		const chosen = [...strong, ...lines.filter((l) => !l.strong)].slice(
			0,
			ITEMS_PER_FACT,
		);
		const where = scope.repo === "general" ? "" : ` in ${scope.repo}`;
		const header = `Lessons from user decisions${where} (${scope.harness}, ${scope.topic}):`;
		const content = clip(
			[header, ...chosen.map((l) => `- ${l.line}`)].join("\n"),
			FACT_CHARS,
		);
		lessons.push({
			scope,
			content,
			metadata: {
				version: 1,
				kind: strong.length > 0 ? "prefer_avoid" : "decision",
				scope,
				evidenceEventIds: chosen.map((line) => line.event.id),
				learnedFromUserIds: [
					...new Set(
						ordered
							.filter((e) => e.scopeKind === "personal")
							.map((e) => e.scopeId),
					),
				],
				ownerUserId: ownerOf(ordered[0]!),
				signalCounts,
				lastEventAt: ordered[0]!.occurredAt,
			},
		});
	}
	return lessons;
}

/**
 * The miner's own lesson (waiting for approval, or auto-confirmed) that no
 * person has reviewed since: safe to replace.
 */
export function isReplaceableLesson(fact: {
	reviewStatus: string | null;
	metadata: unknown;
}): boolean {
	const meta = rec(fact.metadata);
	if (rec(meta.memoryLifecycle).lastReview) return false;
	// Retired for not reducing corrections (`lesson-retirement.ts`):
	// settled like a person's archive, so it is not learned again.
	if (rec(meta.learningFeed).retired) return false;
	return (
		fact.reviewStatus === "pending" ||
		(fact.reviewStatus === "confirmed" &&
			rec(meta.learningFeed).autoConfirmed === true)
	);
}

/**
 * A rule no owner or admin decided on yet, also when an agent reworded it.
 * One they retired and someone else restored still counts as decided.
 */
export function isWaitingRule(fact: {
	reviewStatus: string | null;
	metadata: unknown;
}): boolean {
	const feed = rec(rec(fact.metadata).learningFeed);
	return (
		fact.reviewStatus === "pending" &&
		feed.retired !== true &&
		// Older restores left no proof of who retired the rule. Only answers given
		// since then carry the mark, so a new lesson is a person's later word.
		!Array.isArray(feed.retiredTexts)
	);
}

/** Why the miner closes a lesson when the decisions behind it hold no rule. */
export const NO_LASTING_RULE = "No lasting rule in the decisions for topic";

/** A lesson the miner replaced or closed before anyone reviewed it. */
export function wasReplacedUnreviewed(fact: {
	reviewStatus: string | null;
	metadata: unknown;
	validTo: string | null;
}): boolean {
	const meta = rec(fact.metadata);
	return (
		fact.validTo !== null &&
		!rec(meta.memoryLifecycle).lastReview &&
		(fact.reviewStatus === "pending" ||
			fact.reviewStatus === "superseded" ||
			// Earlier runs closed a lesson without changing its review status.
			(isReplaceableLesson(fact) &&
				text(meta.invalidationReason).startsWith(NO_LASTING_RULE)))
	);
}

export function evidenceIdsOf(metadata: unknown): string[] {
	const ids = rec(rec(metadata).learningFeed).evidenceEventIds;
	return Array.isArray(ids)
		? ids.filter((id): id is string => typeof id === "string")
		: [];
}
