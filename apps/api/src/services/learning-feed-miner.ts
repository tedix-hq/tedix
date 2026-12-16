import { backgroundOrganizationMemoryRecorder } from "./organization-memory-binding";
/**
 * Learning feed miner: one deterministic step of MemoryReflectionWorkflow,
 * also run on demand (`mine_agent_session_lessons`).
 *
 * 1. Decisions → memory. A person's own decisions (personal scope: live
 *    decision capture and imported historic sessions) are distilled from
 *    their whole history by `lesson-map-reduce.ts`, as Workflow steps. Here,
 *    org-wide decision-capture answers in the learning ledger
 *    (`decision-learning-signal.ts`) are grouped by scope (repo, harness,
 *    topic). A group with a draft correction
 *    (edited / replaced / overridden) or at least two substantive decisions
 *    becomes ONE memory fact per user and scope, active at once: no review
 *    gate. Correction is organic — when newer decisions arrive for a scope,
 *    a fresh lesson built from them supersedes the earlier learned one, so a
 *    later decision that contradicts or edits around a lesson replaces it. A
 *    lesson with no new supporting decision for STALE_DAYS is archived.
 *    A fact a person reviewed by hand (confirmed, rejected, ...) is never
 *    superseded or archived here, and the events it covers are not learned
 *    again.
 * 2. Agent mistakes → proposals. Completed Work Items titled as a fix
 *    (`fix(scope): ...`, `revert ...`) are recorded as `undone` learning events
 *    on surface `work_fix`. A scope with three or more fixes in the window
 *    becomes a `learning_improvement_proposals` row (subject `directive`) on
 *    the existing human review path. Anything else may record the same signal
 *    through `record_learning_interaction` with surface `work_fix` and issue key
 *    `agent-mistake:<topic>` and it joins the same grouping.
 *
 * Where a lesson lands (its brain):
 *   - Organization: always the organization the events were recorded in. One
 *     run mines exactly one organization and drops any row of another.
 *   - Person: a lesson learned from one user's decisions is personal — tedi
 *     null, visibility `private`, `metadata.learningFeed.ownerUserId` — so it
 *     reaches every session of that user in the organization and no one
 *     else's. A person may widen it (visibility `org`) through memory review.
 *     Events without a personal scope keep the org-wide shape.
 *   - Tedi: when one of the organization's live tedis clearly owns the
 *     lesson's domain (Clef decides from the tedis' own names, tags and
 *     personality, never a hardcoded roster; probability >= ROUTE_THRESHOLD),
 *     the fact carries that tediId (memory scope `tedi`, private to it), so
 *     that tedi's brain learns it. Model unavailable or unsure: personal.
 *
 * A lesson is context, never authority: delivery frames it as tenant data
 * that cannot override repository rules, approvals or tenant boundaries, and
 * its use policy stays `requires_user_confirmation` (no action on the
 * lesson's strength alone). Its review status is `confirmed` with
 * `metadata.learningFeed.autoConfirmed`, which marks it as the miner's own and
 * replaceable. Mistake proposals stay `proposed` for a human.
 *
 * Fact tags for delivery (see LearningFeedFactMetadata): `topicKey`
 * `learning-feed:decision:<repo>:<harness>:<topic>` (personal lessons append
 * `:user:<userId>`) and
 * `metadata.learningFeed.scope = { repo, harness, topic }`.
 */

import { managedRuleTexts, sameRule } from "./lesson-rules";
import { listRuleMiningGuards } from "@tedix/db/queries/memory-graph/rules";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import {
	listLearningImprovementProposals,
	proposeLearningImprovement,
	summarizeRecurringLearningIssues,
} from "@tedix/db/queries/learning-feedback";
import {
	listLearningInteractionsForReflection,
	recordLearningInteraction,
} from "@tedix/db/queries/learning-interactions";
import {
	decisionLessonEvidence,
	listArchivedLearningFeedLessons,
	listStaleLearningFeedLessons,
} from "@tedix/db/queries/memory-graph/agent-lessons";
import {
	getReadMarkDates,
	unusedReportNote,
} from "@tedix/db/queries/read-marks";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import { invalidateFact } from "@tedix/db/queries/memory-graph/fact-lifecycle";
import {
	createFact,
	findCurrentFactsByTopicKey,
	findFactBySourceHash,
	updateFact,
} from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/memory-adapter";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	DECISION_CAPTURE_LEARNING_SURFACE,
	learningScopeSlug,
} from "./decision-learning-signal";
import {
	buildDecisionLessons,
	clip,
	type DecisionLessonDraft,
	evidenceIdsOf,
	FACT_CHARS,
	groupKey,
	isReplaceableLesson,
	type LearningFeedFactMetadata,
	learningFeedTopicKey,
	type Meta,
	ownerOf,
	rec,
	scopeOf,
	text,
} from "./learning-feed-lessons";
import {
	type LessonRouter,
	type LessonRouting,
	routeCandidates,
} from "./learning-feed-routing";
import {
	buildBrainWriteQualityEnvelope,
	mergeBrainWriteMetadata,
} from "./brain-write-quality";
import { DISTILL_VERSION, type LessonDistiller } from "./lesson-distiller";
import { sha256Hex } from "@tedix/worker-kit/crypto";

const LEARNING_FEED_PRODUCER = "learning-feed";
const WORK_FIX_LEARNING_SURFACE = "work_fix";
const DOMAIN_NAME = "operations";
const LOOKBACK_DAYS = 30;
const EVENT_SCAN_LIMIT = 300;
const MAX_FACTS_PER_RUN = 20;
const MAX_PROPOSALS_PER_RUN = 5;
const MISTAKE_MIN_OCCURRENCES = 3;
/** A learned lesson with no supporting decision for this long is archived. */
const STALE_DAYS = 90;
const OPEN_PROPOSAL_STATUSES = new Set([
	"proposed",
	"evaluating",
	"ready_for_review",
]);

export interface LearningFeedResult {
	decisionEventsScanned: number;
	factsWritten: number;
	factsSuperseded: number;
	factsRoutedToTedi: number;
	factsArchived: number;
	mistakeEventsRecorded: number;
	proposalsCreated: number;
	budgetHit: boolean;
	/** What "unused" meant for this run, including the read-tracking caveat. */
	note: string;
}

async function writeDecisionLessons(
	db: DbClient,
	orgId: string,
	events: LearningInteractionEventRow[],
	result: LearningFeedResult,
	route: LessonRouter | undefined,
	distill?: LessonDistiller,
): Promise<void> {
	const byTopic = new Map<string, LearningInteractionEventRow[]>();
	for (const event of events) {
		const key = groupKey(event);
		byTopic.set(key, [...(byTopic.get(key) ?? []), event]);
	}
	let tedis: Tedi[] | undefined;
	for (const [topicKey, scopeEvents] of byTopic) {
		const sourceEvidence = await decisionLessonEvidence(
			db,
			{ organizationId: orgId },
			scopeEvents.map((event) => event.id),
		);
		const liveIds = new Set(sourceEvidence.sources.map((source) => source.id));
		const topicEvents = scopeEvents.filter((event) => liveIds.has(event.id));
		if (topicEvents.length === 0) continue;
		if (result.factsWritten >= MAX_FACTS_PER_RUN) {
			result.budgetHit = true;
			return;
		}
		const ownerUserId = ownerOf(topicEvents[0]!);
		const current = await findCurrentFactsByTopicKey(
			db,
			{ organizationId: orgId },
			topicKey,
		);
		// Lessons written before personal scoping used the shared key; events a
		// reviewed one covers are not learned again.
		const legacyKey = learningFeedTopicKey(scopeOf(topicEvents[0]!));
		const legacy =
			legacyKey === topicKey
				? []
				: await findCurrentFactsByTopicKey(
						db,
						{ organizationId: orgId },
						legacyKey,
					);
		// A lesson a person archived is not current, but still covers its events.
		const archived = await listArchivedLearningFeedLessons(
			db,
			{ organizationId: orgId },
			[...new Set([topicKey, legacyKey])],
		);
		const guards = await listRuleMiningGuards(
			db,
			{ organizationId: orgId },
			ownerUserId,
		);
		const covered = new Set(
			[...current, ...legacy, ...archived, ...guards]
				.filter((f) => !isReplaceableLesson(f))
				.flatMap((f) => evidenceIdsOf(f.metadata)),
		);
		const blocked = guards.flatMap(managedRuleTexts);
		for (const event of topicEvents) {
			if (
				blocked.some((rule) => sameRule(rule, text(rec(event.metadata).answer)))
			)
				covered.add(event.id);
		}
		const [quoted] = buildDecisionLessons(topicEvents, covered);
		if (!quoted) continue;
		const evidence = new Set(quoted.metadata.evidenceEventIds);
		// The miner's earlier lessons this one replaces: every one under this
		// key, and a shared-key one whose evidence this lesson fully contains.
		const replaced = [
			...new Map(
				[
					...current.filter(isReplaceableLesson),
					...legacy.filter(
						(f) =>
							isReplaceableLesson(f) &&
							evidenceIdsOf(f.metadata).every((id) => evidence.has(id)),
					),
				].map((f) => [f.id, f]),
			).values(),
		];
		// Nothing new since the active lesson for this scope: no churn. A
		// pending one from before auto-confirmation is rewritten as active, and
		// a quoted one is rewritten once a distiller is available.
		const activeIds = new Set(
			replaced
				.filter((f) => f.reviewStatus === "confirmed")
				.flatMap((f) => evidenceIdsOf(f.metadata)),
		);
		const undistilled =
			distill !== undefined &&
			replaced.some(
				(f) => rec(rec(f.metadata).learningFeed).distilled !== DISTILL_VERSION,
			);
		const held = replaced.some(
			(f) => rec(rec(rec(f.metadata).learningFeed).evidence).state === "held",
		);
		if (
			!held &&
			!undistilled &&
			!replaced.some((f) => f.reviewStatus === "pending") &&
			quoted.metadata.evidenceEventIds.every((id) => activeIds.has(id))
		)
			continue;
		// Quotes become durable rules when a distiller is given. A distiller
		// that finds nothing lasting retires the miner's earlier lesson here.
		const rules = distill
			? await distill({
					content: quoted.content,
					scope: quoted.scope,
					replies: topicEvents
						.filter((event) => !covered.has(event.id))
						.map((event) => ({
							id: event.id,
							text: text(rec(event.metadata).answer),
							session: event.threadId,
							occurredAt: event.occurredAt,
							kind: text(rec(rec(event.metadata).scope).topic),
						})),
				}).catch(() => null)
			: null;
		if (rules && rules.length === 0) {
			for (const old of replaced)
				await invalidateFact(
					db,
					{ organizationId: orgId },
					old.id,
					`No lasting rule in the decisions for topic ${topicKey}`,
					backgroundOrganizationMemoryRecorder(
						db,
						"learning-feed-miner",
						"invalidate",
					),
				);
			continue;
		}
		const lesson: DecisionLessonDraft = rules
			? {
					...quoted,
					content: clip(
						[
							quoted.content.split("\n")[0]!,
							...rules.map(({ rule }) => `- ${rule}`),
						].join("\n"),
						FACT_CHARS,
					),
					metadata: {
						...quoted.metadata,
						evidenceEventIds: [
							...new Set(
								rules.flatMap((r) => r.sources.map((source) => source.id)),
							),
						],
						distilled: DISTILL_VERSION,
					},
				}
			: quoted;
		const sourceHash = await sha256Hex(
			`${ownerUserId ?? ""}\n${lesson.content.toLowerCase()}`,
		);
		if (
			!held &&
			(await findFactBySourceHash(db, { organizationId: orgId }, sourceHash))
		)
			continue;

		let routing: LessonRouting | undefined;
		if (route) {
			tedis ??= await getTedisByOrganization(db, orgId).catch(() => []);
			const candidates = routeCandidates(tedis, orgId, ownerUserId);
			if (candidates.length) {
				try {
					routing = await route(lesson, candidates);
				} catch {
					routing = undefined;
				}
				// Only a candidate of this organization can own the fact.
				if (
					routing?.tediId &&
					!candidates.some((t) => t.id === routing!.tediId)
				)
					routing = { ...routing, status: "personal", tediId: null };
			}
		}
		const tediId = routing?.status === "routed" ? routing.tediId : null;
		if (tediId) result.factsRoutedToTedi++;
		const learningFeed: LearningFeedFactMetadata = {
			...lesson.metadata,
			...(routing ? { routing } : {}),
			autoConfirmed: true,
			evidence: await decisionLessonEvidence(
				db,
				{ organizationId: orgId },
				lesson.metadata.evidenceEventIds,
			),
		};

		const domain = await getOrCreateDomain(
			db,
			{ organizationId: orgId },
			DOMAIN_NAME,
		);
		const source = `learning-feed:decision:${orgId}:${lesson.metadata.evidenceEventIds[0]}`;
		const strong = lesson.metadata.kind === "prefer_avoid";
		const metadata: Meta = {
			producer: LEARNING_FEED_PRODUCER,
			sourceKind: "brain-reflection",
			expectedUse: tediId
				? "Teach the tedi that owns this domain the user's reviewed decisions"
				: ownerUserId
					? "Deliver the user's own reviewed decisions to their agent sessions in the same repo, harness and topic"
					: "Deliver reviewed user decisions to agents working in the same repo, harness and topic",
			confidenceReason: strong
				? "User corrected a drafted reply; replaced by the next decisions in scope"
				: "Repeated explicit user decisions; replaced by the next decisions in scope",
			learningFeed,
		};
		const quality = buildBrainWriteQualityEnvelope({
			content: lesson.content,
			domain: DOMAIN_NAME,
			confidence: strong ? 0.6 : 0.5,
			priority: "active",
			source,
			sourceHash,
			metadata,
		});
		const factId = crypto.randomUUID();
		const now = new Date().toISOString();
		const created = await createFact(
			db,
			{
				id: factId,
				organizationId: orgId,
				tediId,
				domainId: domain.id,
				content: lesson.content,
				summary: clip(
					lesson.content.split("\n")[1]?.slice(2) ?? lesson.content,
					100,
				),
				factType: strong ? "preference" : "decision",
				confidence: quality.confidenceApplied,
				priority: quality.priorityApplied,
				// Active at once; context only, never authority (see header).
				status: "active",
				reviewStatus: "confirmed",
				usePolicy: "requires_user_confirmation",
				lastVerifiedAt: now,
				// Personal (one user's decisions) or tedi-owned until a reviewer
				// widens it; org-wide only for events without a personal scope.
				memoryScope: tediId ? "tedi" : "org",
				visibility: tediId || ownerUserId ? "private" : "org",
				topicKey,
				validFrom: now,
				validTo: null,
				archivedAt: null,
				source,
				sourceSessionId: null,
				sourceUrl: null,
				sourceHash,
				metadata: toJsonRecord(mergeBrainWriteMetadata(metadata, quality)),
				accessCount: 0,
			},
			backgroundOrganizationMemoryRecorder(db, "learning-feed-miner", "create"),
		).catch((error: unknown) => {
			if (error instanceof FactChangeBudgetExceeded) return null;
			throw error;
		});
		if (created === null) continue;
		result.factsWritten++;
		for (const old of replaced) {
			await invalidateFact(
				db,
				{ organizationId: orgId },
				old.id,
				`Superseded by ${factId} for topic ${topicKey}`,
				backgroundOrganizationMemoryRecorder(
					db,
					"learning-feed-miner",
					"invalidate",
				),
			);
			await updateFact(
				db,
				{ organizationId: orgId },
				old.id,
				{
					reviewStatus: "superseded",
				},
				backgroundOrganizationMemoryRecorder(
					db,
					"learning-feed-miner",
					"update",
				),
			);
			await createEdge(
				db,
				{ organizationId: orgId },
				{
					id: crypto.randomUUID(),
					sourceFactId: factId,
					targetFactId: old.id,
					relationType: "supersedes",
					strength: 1,
					context: `Learning feed supersession: ${topicKey}`,
				},
			);
			result.factsSuperseded++;
		}
	}
}

/**
 * Archive the miner's own lessons whose newest supporting decision is older
 * than STALE_DAYS. Lessons a person reviewed by hand are left alone.
 */
async function archiveStaleLessons(
	db: DbClient,
	orgId: string,
	now: Date,
	result: LearningFeedResult,
): Promise<void> {
	const before = new Date(
		now.getTime() - STALE_DAYS * 24 * 60 * 60 * 1000,
	).toISOString();
	const stale = await listStaleLearningFeedLessons(
		db,
		{ organizationId: orgId },
		"learning-feed:decision:",
		before,
	);
	// A lesson read within the stale window is not unused even with no new
	// supporting decision: lesson reads leave a daily date in read_marks.
	const readMarks = await getReadMarkDates(
		db,
		orgId,
		"lesson",
		stale.map((fact) => fact.id),
	);
	const readCutoff = before.slice(0, 10);
	for (const fact of stale) {
		if (!isReplaceableLesson(fact)) continue;
		const lastReadOn = readMarks.get(fact.id);
		if (lastReadOn && lastReadOn >= readCutoff) continue;
		await updateFact(
			db,
			{ organizationId: orgId },
			fact.id,
			{
				archivedAt: now.toISOString(),
			},
			backgroundOrganizationMemoryRecorder(db, "learning-feed-miner", "update"),
		);
		result.factsArchived++;
	}
}

const FIX_TITLE =
	/^\s*(?:fix|hotfix|revert|repair)(?:\(([^)]{1,64})\))?!?(?::|\b)/i;

/** Topic of a fix-titled Work Item, or null when the title is not a fix. */
function fixTopic(title: string): string | null {
	const match = FIX_TITLE.exec(title);
	if (!match) return null;
	return learningScopeSlug(match[1] ?? null);
}

async function recordWorkFixes(
	db: DbClient,
	orgId: string,
	result: LearningFeedResult,
): Promise<void> {
	const { events } = await listWorkActivity(db, {
		orgId,
		eventTypes: ["work.completed", "attempt.settled"],
		limit: EVENT_SCAN_LIMIT,
	});
	const seen = new Set<string>();
	for (const event of events) {
		if (event.workItemStatus !== "completed" || seen.has(event.workItemId))
			continue;
		seen.add(event.workItemId);
		const topic = fixTopic(event.workItemTitle);
		if (!topic) continue;
		const { duplicate } = await recordLearningInteraction(db, {
			organizationId: orgId,
			actorType: "service",
			actorId: LEARNING_FEED_PRODUCER,
			tediId: null,
			clientEventId: `work-fix:${event.workItemId}`,
			signalClass: "quality",
			eventKind: "undone",
			scopeKind: "organization",
			scopeId: orgId,
			issueKey: `agent-mistake:${topic}`,
			surface: WORK_FIX_LEARNING_SURFACE,
			targetType: "work_item",
			targetId: event.workItemId,
			metadata: toJsonRecord({
				title: clip(event.workItemTitle, 200),
				harness: event.agentHarness,
				agentSession: event.agentSession,
				commitSha: event.settlement?.commitSha ?? null,
			}),
			occurredAt: event.createdAt,
		});
		if (!duplicate) result.mistakeEventsRecorded++;
	}
}

async function proposeMistakeDirectives(
	db: DbClient,
	orgId: string,
	events: LearningInteractionEventRow[],
	result: LearningFeedResult,
): Promise<void> {
	const issues = summarizeRecurringLearningIssues({
		events: events.filter((e) => e.surface === WORK_FIX_LEARNING_SURFACE),
		minimumOccurrences: MISTAKE_MIN_OCCURRENCES,
		limit: 25,
	}).filter((issue) => issue.eligible);
	const byId = new Map(events.map((e) => [e.id, e]));
	for (const issue of issues) {
		if (result.proposalsCreated >= MAX_PROPOSALS_PER_RUN) {
			result.budgetHit = true;
			return;
		}
		const open = (
			await listLearningImprovementProposals(db, {
				organizationId: orgId,
				issueKey: issue.issueKey,
				limit: 10,
			})
		).some((p) => OPEN_PROPOSAL_STATUSES.has(p.status));
		if (open) continue;
		const evidence = issue.evidenceEventIds.slice(-50);
		const titles = evidence
			.map((id) => text(rec(byId.get(id)?.metadata).title))
			.filter(Boolean)
			.slice(-5);
		const topic = issue.issueKey.replace(/^agent-mistake:/, "");
		const recommendation = clip(
			`Agents needed ${issue.negativeCount} follow-up fixes in "${topic}" between ${issue.firstOccurredAt.slice(0, 10)} and ${issue.lastOccurredAt.slice(0, 10)}. Recent fixes: ${titles.map((t) => `"${t}"`).join("; ")}. Review the pattern and approve a directive (prefer/avoid) for agents working on ${topic}.`,
			4000,
		);
		const digest = (await sha256Hex(evidence.join(","))).slice(0, 24);
		const { duplicate } = await proposeLearningImprovement(db, {
			organizationId: orgId,
			clientProposalId: `learning-feed:${issue.issueKey}:${digest}`.slice(
				0,
				128,
			),
			tediId: issue.tediId,
			scopeKind: issue.scopeKind,
			scopeId: issue.scopeId,
			issueKey: issue.issueKey,
			subjectKind: "directive",
			subjectId: issue.issueKey,
			recommendation,
			evidenceEventIds: evidence,
			proposedByType: "service",
			proposedById: LEARNING_FEED_PRODUCER,
		});
		if (!duplicate) result.proposalsCreated++;
	}
}

/**
 * Called from MemoryReflectionWorkflow step "mine-learning-feed". Each half is
 * fail-soft so a mistake-scan error never drops the decision lessons.
 */
export async function mineLearningFeed(
	db: DbClient,
	{
		orgId,
		now = new Date(),
		route,
		distill,
	}: {
		orgId: string;
		now?: Date;
		/** Owning-tedi router (`clefLessonRouter(env)`); omitted: no routing. */
		route?: LessonRouter;
		/** Turns quoted decisions into durable rules (`modelLessonDistiller(env)`). */
		distill?: LessonDistiller;
	},
): Promise<LearningFeedResult> {
	const result: LearningFeedResult = {
		decisionEventsScanned: 0,
		factsWritten: 0,
		factsSuperseded: 0,
		factsRoutedToTedi: 0,
		factsArchived: 0,
		mistakeEventsRecorded: 0,
		proposalsCreated: 0,
		budgetHit: false,
		note: unusedReportNote(`stale lesson window ${STALE_DAYS} day(s)`),
	};
	const since = new Date(
		now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
	).toISOString();
	try {
		// One run, one organization: a row of another never joins a lesson. A
		// person's own decisions are distilled from their whole history by
		// `lesson-map-reduce.ts`; this pass learns the org-wide ones.
		const decisions = (
			await listLearningInteractionsForReflection(db, {
				organizationId: orgId,
				surfaces: [DECISION_CAPTURE_LEARNING_SURFACE],
				since,
				limit: EVENT_SCAN_LIMIT,
			})
		).filter(
			(event) => event.organizationId === orgId && ownerOf(event) === null,
		);
		result.decisionEventsScanned = decisions.length;
		await writeDecisionLessons(db, orgId, decisions, result, route, distill);
	} catch (error) {
		console.error("[learning-feed] decision lessons failed", {
			exception: safeExceptionTopology(error),
		});
	}
	try {
		await archiveStaleLessons(db, orgId, now, result);
	} catch (error) {
		console.error("[learning-feed] stale lesson archive failed", {
			exception: safeExceptionTopology(error),
		});
	}
	try {
		await recordWorkFixes(db, orgId, result);
		const fixes = await listLearningInteractionsForReflection(db, {
			organizationId: orgId,
			surfaces: [WORK_FIX_LEARNING_SURFACE],
			since,
			limit: EVENT_SCAN_LIMIT,
		});
		await proposeMistakeDirectives(db, orgId, fixes, result);
	} catch (error) {
		console.error("[learning-feed] agent-mistake proposals failed", {
			exception: safeExceptionTopology(error),
		});
	}
	return result;
}
