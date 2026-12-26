import type { DbClient } from "@tedix/db/client";
import { listLearningOwnersForReflection } from "@tedix/db/queries/learning-interactions";
import { filterEvidenceBackedLessons } from "@tedix/db/queries/memory-graph/agent-lesson-evidence";
import {
	type CurrentLearningFeedLessonRow,
	listArchivedLearningFeedLessonsForOwner,
	listCurrentLearningFeedLessons,
} from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import { listRuleMiningGuards } from "@tedix/db/queries/memory-graph/rules";
import { isReplaceableLesson } from "./learning-feed-lessons";
import {
	DECISION_SURFACES,
	rec,
	type RuleCandidate,
	type Subject,
} from "./lesson-map";
import { bySupport } from "./lesson-reduce";
import { managedRuleTexts } from "./lesson-rules";

/** Bumped when chunking, prompts or planning change: lessons are rebuilt once. */
export const MAP_REDUCE_VERSION = 7;

const MAX_OWNERS_PER_RUN = 10;

/** Delivery shows at most 600 characters of one lesson. */
const LESSON_CHARS = 600;
const MAX_RULES_PER_LESSON = 10;
/**
 * Standing lessons arrive first in every session and share its lesson budget
 * with written rules, so they stay compact: a few short rules each.
 */
const STANDING_CHARS = 450;
const MAX_STANDING_RULES = 8;
/** Answer-style rules lead a standing lesson: they shape every reply. */
const MAX_VOICE_RULES = 3;

const LESSON_PREFIX = "learning-feed:decision:";
const ANY = "general";
const STANDING_TOPIC = "standing";

const SUBJECT_TITLES: Record<Subject, string> = {
	communication: "How to answer and report",
	git: "Git and shipping",
	deploy: "Deploys, CI and proof",
	agents: "Tedis, agents and delegation",
	work: "Work board and tracking",
	coding: "Code and architecture",
	personal: "Non-coding and personal operations",
};

/** Subjects about how the person works, not about one codebase. */
const GENERAL_SUBJECTS = new Set<Subject>([
	"communication",
	"agents",
	"personal",
]);
const STANDING_HEADER = "How the user works:";

export interface PlannedLesson {
	topicKey: string;
	scope: { repo: string; harness: string; topic: string };
	standing: boolean;
	content: string;
	rules: RuleCandidate[];
}

function personalLessonTopicKey(
	ownerUserId: string,
	repo: string,
	topic: string,
): string {
	return `${LESSON_PREFIX}${repo}:general:${topic}:user:${ownerUserId}`;
}

/** Applies in any session: not tied to one repository's code. */
function isGeneral(rule: RuleCandidate): boolean {
	return (
		GENERAL_SUBJECTS.has(rule.subject) ||
		rule.repos.includes(ANY) ||
		rule.repos.length >= 2
	);
}

function fill(
	header: string,
	rules: RuleCandidate[],
	accept: (rule: RuleCandidate, taken: RuleCandidate[]) => boolean = () => true,
	limit: { chars: number; rules: number } = {
		chars: LESSON_CHARS,
		rules: MAX_RULES_PER_LESSON,
	},
): RuleCandidate[] {
	const taken: RuleCandidate[] = [];
	let length = header.length;
	for (const rule of rules) {
		if (taken.length >= limit.rules) break;
		const added = rule.rule.length + 3;
		if (length + added > limit.chars || !accept(rule, taken)) continue;
		taken.push(rule);
		length += added;
	}
	return taken;
}

function render(header: string, rules: RuleCandidate[]): string {
	return [header, ...rules.map((r) => `- ${r.rule}`)].join("\n");
}

/**
 * Pure: the standing lessons (within STANDING_CHARS and MAX_STANDING_RULES:
 * up to MAX_VOICE_RULES answer-style rules first, then the most supported
 * rule of each other subject, then the rest by support), then one lesson per
 * scope and subject.
 */
export function planLessons(
	ownerUserId: string,
	rules: RuleCandidate[],
): PlannedLesson[] {
	const ranked = [...rules].sort(bySupport);
	const repoOf = (rule: RuleCandidate) =>
		isGeneral(rule) ? ANY : rule.repos[0]!;
	const lessons: PlannedLesson[] = [];
	const hoisted = new Set<RuleCandidate>();
	// Standing lessons: everywhere, then one per repository, so the most
	// supported rules of a session's scope arrive first within its budget.
	const repos = [ANY, ...new Set(ranked.map(repoOf).filter((r) => r !== ANY))];
	for (const repo of repos) {
		const header =
			repo === ANY ? STANDING_HEADER : `How the user works in ${repo}:`;
		const scoped = ranked.filter((rule) => repoOf(rule) === repo);
		const room = (taken: RuleCandidate[]) => ({
			chars: STANDING_CHARS,
			rules: MAX_STANDING_RULES - taken.length,
		});
		const voice = fill(
			header,
			scoped.filter((rule) => rule.subject === "communication"),
			undefined,
			{ chars: STANDING_CHARS, rules: MAX_VOICE_RULES },
		);
		const diverse = fill(
			render(header, voice),
			scoped.filter((rule) => !voice.includes(rule)),
			(rule, taken) =>
				![...voice, ...taken].some((t) => t.subject === rule.subject),
			room(voice),
		);
		const first = [...voice, ...diverse.sort(bySupport)];
		const standing = [
			...first,
			...fill(
				render(header, first),
				scoped.filter((rule) => !first.includes(rule)),
				undefined,
				room(first),
			),
		];
		if (standing.length === 0) continue;
		for (const rule of standing) hoisted.add(rule);
		lessons.push({
			topicKey: personalLessonTopicKey(ownerUserId, repo, STANDING_TOPIC),
			scope: { repo, harness: ANY, topic: STANDING_TOPIC },
			standing: true,
			content: render(header, standing),
			rules: standing,
		});
	}
	const groups = new Map<string, RuleCandidate[]>();
	for (const rule of ranked) {
		if (hoisted.has(rule)) continue;
		const repo = repoOf(rule);
		const key = `${repo}\u0000${rule.subject}`;
		groups.set(key, [...(groups.get(key) ?? []), rule]);
	}
	for (const [key, group] of groups) {
		const [repo, subject] = key.split("\u0000") as [string, Subject];
		const header = `${SUBJECT_TITLES[subject]}${repo === ANY ? "" : ` in ${repo}`}:`;
		const taken = fill(header, group);
		if (taken.length === 0) continue;
		lessons.push({
			topicKey: personalLessonTopicKey(ownerUserId, repo, subject),
			scope: { repo, harness: ANY, topic: subject },
			standing: false,
			content: render(header, taken),
			rules: taken,
		});
	}
	return lessons;
}

function ownerOfRow(row: { metadata: unknown }): string | null {
	const owner = rec(rec(row.metadata).learningFeed).ownerUserId;
	return typeof owner === "string" && owner ? owner : null;
}

export function evidenceOf(row: { metadata: unknown }): string[] {
	const ids = rec(rec(row.metadata).learningFeed).evidenceEventIds;
	return Array.isArray(ids)
		? ids.filter((id): id is string => typeof id === "string")
		: [];
}

function rulesOf(content: string): string[] {
	return content
		.split("\n")
		.slice(1)
		.filter((line) => line.startsWith("- "))
		.map((line) => line.slice(2).trim());
}

/**
 * The wording of a team rule an owner or admin approved or retired. Text that
 * only waits for approval, which any agent can write, is not part of it.
 */
function decidedRuleTexts(row: {
	content: string;
	reviewStatus: string | null;
	metadata: unknown;
}): string[] {
	const meta = rec(row.metadata);
	const revisions = Array.isArray(meta.memoryAdapterRevisions)
		? meta.memoryAdapterRevisions.map(rec)
		: [];
	const decided =
		row.reviewStatus !== "pending" || rec(meta.learningFeed).retired === true;
	return [
		...new Set([
			...(decided ? [row.content] : []),
			...revisions
				.filter((revision) => revision.review === "approved")
				.map((revision) => String(revision.value)),
		]),
	];
}

export interface HistorySignature {
	version: number;
	events: number;
	newestAt: string;
	/**
	 * Lessons the person reviewed or archived: archiving one by hand changes
	 * what is covered and blocked, so the history is distilled again.
	 */
	settled: number;
	/** Written by an incremental pass: the nightly run still re-reads all. */
	incremental?: true;
}

export interface OwnerPreparation {
	ownerUserId: string;
	signature: HistorySignature;
	/** Nothing changed since the last complete run. */
	skip: boolean;
	/** Events a person-reviewed or person-archived lesson or rule covers. */
	covered: string[];
	/** Rules of those lessons: never learned again. A waiting team rule is none. */
	blocked: string[];
}

export async function ownerLessons(
	db: DbClient,
	orgId: string,
	ownerUserId: string,
): Promise<CurrentLearningFeedLessonRow[]> {
	return (
		await listCurrentLearningFeedLessons(
			db,
			{ organizationId: orgId },
			LESSON_PREFIX,
			500,
			ownerUserId,
		)
	).filter((row) => ownerOfRow(row) === ownerUserId);
}

/** People to distil this run, and for each what is already settled. */
export async function prepareOwners(
	db: DbClient,
	orgId: string,
	ownerUserId?: string,
): Promise<OwnerPreparation[]> {
	const owners = await listLearningOwnersForReflection(db, {
		organizationId: orgId,
		surfaces: DECISION_SURFACES,
		limit: MAX_OWNERS_PER_RUN,
		...(ownerUserId ? { ownerUserId } : {}),
	});
	const prepared: OwnerPreparation[] = [];
	for (const owner of owners) {
		const current = await ownerLessons(db, orgId, owner.ownerUserId);
		const replaceable = current.filter(isReplaceableLesson);
		const live = await filterEvidenceBackedLessons(
			db,
			{ organizationId: orgId },
			replaceable,
		);
		const archived = await listArchivedLearningFeedLessonsForOwner(
			db,
			{ organizationId: orgId },
			LESSON_PREFIX,
			owner.ownerUserId,
		);
		const guards = await listRuleMiningGuards(
			db,
			{ organizationId: orgId },
			owner.ownerUserId,
		);
		// The person's own rules settle every wording they had.
		const ruleTexts = (row: CurrentLearningFeedLessonRow) =>
			ownerOfRow(row) === owner.ownerUserId
				? managedRuleTexts(row)
				: decidedRuleTexts(row);
		const settled = [
			...new Map(
				[...current, ...archived, ...guards].map((row) => [row.id, row]),
			).values(),
		].filter(
			(row) =>
				!isReplaceableLesson(row) &&
				(!row.metadata?.managedRule || ruleTexts(row).length > 0),
		);
		const signature: HistorySignature = {
			version: MAP_REDUCE_VERSION,
			events: owner.events,
			newestAt: owner.newestAt,
			settled: settled.length,
		};
		const skip =
			live.length === replaceable.length &&
			current.some((row) => {
				const run = rec(rec(rec(row.metadata).learningFeed).mapReduce);
				return (
					isReplaceableLesson(row) &&
					run.complete === true &&
					run.incremental !== true &&
					run.version === signature.version &&
					run.events === signature.events &&
					run.newestAt === signature.newestAt &&
					run.settled === signature.settled
				);
			});
		prepared.push({
			ownerUserId: owner.ownerUserId,
			signature,
			skip,
			covered: [...new Set(settled.flatMap(evidenceOf))],
			blocked: settled.flatMap((row) =>
				row.metadata?.managedRule
					? ruleTexts(row).flatMap((text) => [text, ...rulesOf(text)])
					: rulesOf(row.content),
			),
		});
	}
	return prepared;
}
