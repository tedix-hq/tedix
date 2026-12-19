import type { DbClient } from "@tedix/db/client";
import { decisionLessonEvidence } from "@tedix/db/queries/memory-graph/agent-lesson-evidence";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import { invalidateFact } from "@tedix/db/queries/memory-graph/fact-lifecycle";
import { createFact, updateFact } from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { toJsonRecord } from "@tedix/db/utils/json";
import { isReplaceableLesson } from "./learning-feed-lessons";
import {
	DISTILL_VERSION,
	type DistillEnv,
	MAP_REDUCE_MODEL,
	runDistillModel,
} from "./lesson-distiller";
import { clip, rec, type RuleCandidate, subjectOf, text } from "./lesson-map";
import {
	evidenceOf,
	type HistorySignature,
	ownerLessons,
	type PlannedLesson,
} from "./lesson-plan";
import {
	lastingRules,
	mergeByWords,
	mergedFromResponse,
	reducePrompt,
	settle,
} from "./lesson-reduce";
import {
	assignRuleKeys,
	mergeRevoked,
	revokedRulesOf,
	sameRule,
	sharedWords,
} from "./lesson-rules";
import { backgroundOrganizationMemoryRecorder } from "./organization-memory-binding";

const INCREMENTAL_TIMEOUT_MS = 90_000;

export interface WriteResult {
	written: number;
	kept: number;
	superseded: number;
}

/**
 * Write the planned lessons as active (no review gate) and supersede every
 * other lesson the miner wrote for this person. Re-running with the same
 * plan writes nothing new.
 */
export async function writeOwnerLessons(
	db: DbClient,
	input: {
		orgId: string;
		ownerUserId: string;
		lessons: PlannedLesson[];
		signature: HistorySignature;
		complete: boolean;
	},
): Promise<WriteResult> {
	const result: WriteResult = { written: 0, kept: 0, superseded: 0 };
	if (input.lessons.length === 0) return result;
	const replaceable = (
		await ownerLessons(db, input.orgId, input.ownerUserId)
	).filter(isReplaceableLesson);
	// Keys: a rule takes the key of the current rule it restates or revises;
	// a replaced rule is kept as revoked history on the first lesson.
	const previous = assignRuleKeys(
		replaceable.flatMap((row) => storedRules(row) ?? []),
	).rules;
	const keyed = assignRuleKeys(
		input.lessons.flatMap((lesson) => lesson.rules),
		previous,
	);
	let next = 0;
	const lessons = input.lessons.map((lesson) => ({
		...lesson,
		rules: lesson.rules.map(() => keyed.rules[next++]!),
	}));
	const history = mergeRevoked(
		keyed.revoked,
		...replaceable.map((row) => revokedRulesOf(row.metadata)),
	);
	const feedOf = (lesson: PlannedLesson) => ({
		rules: ruleRecords(lesson.rules),
		...(lesson === lessons[0] && history.length
			? { revokedRules: history }
			: {}),
	});
	const keep = new Set<string>();
	const newIdByKey = new Map<string, string>();
	// Topics whose replacement was not written keep their old lesson.
	const skippedTopics = new Set<string>();
	const domain = await getOrCreateDomain(
		db,
		{ organizationId: input.orgId },
		"operations",
	);
	for (const lesson of lessons) {
		const evidence = await decisionLessonEvidence(
			db,
			{ organizationId: input.orgId },
			lesson.rules.flatMap((r) => r.eventIds),
		);
		const same = replaceable.find(
			(row) =>
				row.topicKey === lesson.topicKey && row.content === lesson.content,
		);
		if (same) {
			keep.add(same.id);
			result.kept++;
			// Unchanged lesson, newer history: record the run so it is skipped.
			const meta = rec(same.metadata);
			await updateFact(db, { organizationId: input.orgId }, same.id, {
				metadata: toJsonRecord({
					...meta,
					learningFeed: {
						...rec(meta.learningFeed),
						...feedOf(lesson),
						evidence,
						evidenceEventIds: [
							...new Set(lesson.rules.flatMap((r) => r.eventIds)),
						],
						mapReduce: { ...input.signature, complete: input.complete },
					},
				}),
			});
			continue;
		}
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const sessions = new Set(lesson.rules.flatMap((r) => r.sessions)).size;
		const created = await createFact(
			db,
			{
				id,
				organizationId: input.orgId,
				tediId: null,
				domainId: domain.id,
				content: lesson.content,
				summary: clip(lesson.rules[0]!.rule, 100),
				factType: "preference",
				confidence: Math.min(0.9, 0.5 + sessions / 100),
				priority: lesson.standing ? "core" : "active",
				// Active at once; context only, never authority.
				status: "active",
				reviewStatus: "confirmed",
				usePolicy: "requires_user_confirmation",
				lastVerifiedAt: now,
				memoryScope: "org",
				visibility: "private",
				topicKey: lesson.topicKey,
				validFrom: now,
				validTo: null,
				archivedAt: null,
				source: `learning-feed:map-reduce:${input.orgId}:${input.ownerUserId}`,
				sourceSessionId: null,
				sourceUrl: null,
				sourceHash: null,
				metadata: toJsonRecord({
					producer: "learning-feed",
					sourceKind: "brain-reflection",
					expectedUse: lesson.standing
						? "Deliver the user's standing preferences to every one of their agent sessions"
						: "Deliver the user's rules for this subject to their agent sessions in this scope",
					confidenceReason: `Stated in ${sessions} of the user's sessions; replaced by the next distillation`,
					learningFeed: {
						version: 1,
						kind: "decision",
						scope: lesson.scope,
						evidenceEventIds: [
							...new Set(lesson.rules.flatMap((r) => r.eventIds)),
						].slice(0, 200),
						learnedFromUserIds: [input.ownerUserId],
						ownerUserId: input.ownerUserId,
						autoConfirmed: true,
						evidence,
						signalCounts: {},
						lastEventAt: lesson.rules
							.map((r) => r.newestAt)
							.sort()
							.at(-1),
						distilled: DISTILL_VERSION,
						...(lesson.standing ? { hoisted: true } : {}),
						subject: lesson.scope.topic,
						// Everything an incremental pass needs to merge the rule again.
						...feedOf(lesson),
						mapReduce: { ...input.signature, complete: input.complete },
					},
				}),
				accessCount: 0,
			},
			backgroundOrganizationMemoryRecorder(db, "lesson-map-reduce", "create"),
		).catch((error: unknown) => {
			if (error instanceof FactChangeBudgetExceeded) return null;
			throw error;
		});
		if (created === null) {
			skippedTopics.add(lesson.topicKey);
			continue;
		}
		newIdByKey.set(lesson.topicKey, id);
		result.written++;
	}
	for (const old of replaceable) {
		if (keep.has(old.id)) continue;
		if (old.topicKey && skippedTopics.has(old.topicKey)) continue;
		const successor = old.topicKey ? newIdByKey.get(old.topicKey) : undefined;
		await invalidateFact(
			db,
			{ organizationId: input.orgId },
			old.id,
			successor
				? `Superseded by ${successor} for topic ${old.topicKey}`
				: "Superseded by the person's distilled subject lessons",
			backgroundOrganizationMemoryRecorder(
				db,
				"lesson-map-reduce",
				"invalidate",
			),
		);
		await updateFact(
			db,
			{ organizationId: input.orgId },
			old.id,
			{
				reviewStatus: "superseded",
			},
			backgroundOrganizationMemoryRecorder(db, "lesson-map-reduce", "update"),
		);
		if (successor)
			await createEdge(
				db,
				{ organizationId: input.orgId },
				{
					id: crypto.randomUUID(),
					sourceFactId: successor,
					targetFactId: old.id,
					relationType: "supersedes",
					strength: 1,
					context: `Learning feed distillation: ${old.topicKey}`,
				},
			);
		result.superseded++;
	}
	return result;
}

/** Stored per rule: everything a later merge needs, and its key. */
function ruleRecords(rules: RuleCandidate[]) {
	return rules.map((r) => ({
		rule: r.rule,
		key: r.key,
		sessions: r.sessions.length,
		newestAt: r.newestAt,
		createdAt: r.createdAt ?? r.newestAt,
		subject: r.subject,
		repos: r.repos,
		standing: r.standing,
		eventIds: r.eventIds.slice(0, 20),
		...(r.rank !== undefined ? { rank: r.rank } : {}),
	}));
}

/** A lesson's rules as stored, or null when one lacks what a merge needs. */
export function storedRules(row: {
	metadata: unknown;
}): RuleCandidate[] | null {
	const feed = rec(rec(row.metadata).learningFeed);
	if (!Array.isArray(feed.rules)) return null;
	const evidence = evidenceOf(row);
	const rules: RuleCandidate[] = [];
	for (const value of feed.rules) {
		const stored = rec(value);
		const subject = subjectOf(text(stored.subject));
		const repos = Array.isArray(stored.repos)
			? stored.repos.filter((r): r is string => typeof r === "string")
			: [];
		const rule = text(stored.rule);
		const newestAt = text(stored.newestAt);
		if (!subject || !rule || !newestAt || repos.length === 0) return null;
		const count =
			typeof stored.sessions === "number" ? Math.max(1, stored.sessions) : 1;
		const own = Array.isArray(stored.eventIds)
			? stored.eventIds.filter((id): id is string => typeof id === "string")
			: [];
		rules.push({
			rule,
			subject,
			// Its own decisions; for a rule stored before it kept them, the lesson's.
			eventIds: own.length ? own : evidence,
			...(text(stored.key) ? { key: text(stored.key) } : {}),
			...(text(stored.createdAt) ? { createdAt: text(stored.createdAt) } : {}),
			// Stand-ins for the sessions behind it: only their count is kept.
			sessions: Array.from({ length: count }, (_, i) => `prior:${rule}:${i}`),
			repos,
			newestAt,
			standing: stored.standing === true,
			...(typeof stored.rank === "number" ? { rank: stored.rank } : {}),
		});
	}
	return rules;
}

/**
 * Merge freshly mapped candidates into the person's current rules. Only the
 * current rules on a fresh candidate's topic go to the model with it (the
 * rest stay as they are), so a correction replaces the rule it contradicts,
 * however many sessions stated that rule.
 */
export async function mergeIncrementally(
	env: DistillEnv,
	existing: RuleCandidate[],
	fresh: RuleCandidate[],
	blocked: string[],
): Promise<RuleCandidate[]> {
	if (fresh.length === 0) return settle(lastingRules(existing, blocked));
	const related = existing.filter((rule) =>
		fresh.some(
			(f) => sameRule(rule.rule, f.rule) || sharedWords(rule.rule, f.rule) >= 2,
		),
	);
	const others = existing.filter((rule) => !related.includes(rule));
	const pool = [...related, ...fresh];
	const response = await runDistillModel(env, reducePrompt(pool), {
		maxTokens: 4000,
		model: MAP_REDUCE_MODEL,
		timeoutMs: INCREMENTAL_TIMEOUT_MS,
		surface: "learning-feed-reduce",
	});
	const merged =
		(response === null ? null : mergedFromResponse(response, pool)) ??
		mergeByWords(pool);
	return settle(lastingRules([...others, ...merged], blocked));
}
