import { WORK_FIX_EVENT_PREFIX } from "@tedix/api-contract/schemas/learning-feedback";
import type { DbClient } from "@tedix/db/client";
import {
	listLearningImprovementProposals,
	proposeLearningImprovement,
	summarizeRecurringLearningIssues,
} from "@tedix/db/queries/learning-feedback";
import { recordLearningInteractionsBatch } from "@tedix/db/queries/learning-interactions";
import { decisionLessonEvidence } from "@tedix/db/queries/memory-graph/agent-lesson-evidence";
import {
	listArchivedLearningFeedLessons,
	listStaleLearningFeedLessons,
} from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import { invalidateFact } from "@tedix/db/queries/memory-graph/fact-lifecycle";
import {
	closeUnreviewedFact,
	findCurrentFactsByTopicKey,
	findFactBySourceHash,
	listWaitingCopies,
	replaceUnreviewedFacts,
	updateFact,
} from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import {
	listRuleMiningGuards,
	readTeamRuleDecisions,
} from "@tedix/db/queries/memory-graph/rules";
import { getReadMarkDates } from "@tedix/db/queries/read-marks";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import type { NewMemoryFact } from "@tedix/db/schema/memory-facts";
import type { Tedi } from "@tedix/db/schema/tedis";
import { toJsonRecord } from "@tedix/db/utils/json";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	buildBrainWriteQualityEnvelope,
	mergeBrainWriteMetadata,
} from "./brain-write-quality";
import { learningScopeSlug } from "./decision-learning-signal";
import {
	answeredInTedixOs,
	buildDecisionLessons,
	clip,
	type DecisionLessonDraft,
	evidenceIdsOf,
	FACT_CHARS,
	groupKey,
	isReplaceableLesson,
	isWaitingRule,
	type LearningFeedFactMetadata,
	type Meta,
	NO_LASTING_RULE,
	ownerOf,
	rec,
	text,
	wasReplacedUnreviewed,
} from "./learning-feed-lessons";
import type { LearningFeedResult } from "./learning-feed-miner";
import {
	type LessonRouter,
	type LessonRouting,
	routeCandidates,
} from "./learning-feed-routing";
import { DISTILL_VERSION, type LessonDistiller } from "./lesson-distiller";
import {
	managedRuleTexts,
	rulesIn,
	sameRule,
	settledRuleTexts,
} from "./lesson-rules";
import { backgroundOrganizationMemoryRecorder } from "./organization-memory-binding";

const LEARNING_FEED_PRODUCER = "learning-feed";
export const WORK_FIX_LEARNING_SURFACE = "work_fix";
const DOMAIN_NAME = "operations";
export const EVENT_SCAN_LIMIT = 300;
const MAX_FACTS_PER_RUN = 20;
const MAX_PROPOSALS_PER_RUN = 5;
const MISTAKE_MIN_OCCURRENCES = 3;
/** A learned lesson with no supporting decision for this long is archived. */
export const STALE_DAYS = 90;
const OPEN_PROPOSAL_STATUSES = new Set([
	"proposed",
	"evaluating",
	"ready_for_review",
]);

export async function writeDecisionLessons(
	db: DbClient,
	orgId: string,
	events: LearningInteractionEventRow[],
	result: LearningFeedResult,
	route: LessonRouter | undefined,
	distill?: LessonDistiller,
): Promise<void> {
	// A lesson never mixes decisions a person gave in Tedix OS with others:
	// only the former make a team lesson active, and neither holds back the other.
	const groups = new Map<
		string,
		{ topicKey: string; active: boolean; events: LearningInteractionEventRow[] }
	>();
	for (const event of events) {
		const topicKey = groupKey(event);
		const active = ownerOf(event) !== null || answeredInTedixOs(event);
		const key = `${active}:${topicKey}`;
		const group = groups.get(key) ?? { topicKey, active, events: [] };
		group.events.push(event);
		groups.set(key, group);
	}
	let tedis: Tedi[] | undefined;
	for (const { topicKey, active, events: scopeEvents } of groups.values()) {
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
		// A lesson a person archived is not current, but still covers its events.
		const archived = await listArchivedLearningFeedLessons(
			db,
			{ organizationId: orgId },
			topicKey,
		);
		// A rule that waits, whoever wrote it, never settles what a person's own
		// answers say.
		const settles = (f: { reviewStatus: string | null; metadata: unknown }) =>
			!(active && isWaitingRule(f));
		// Nor does a learned lesson in use that no one reviewed, also when an
		// agent proposed a change to it: newer answers replace it.
		const settlesWording = (f: Parameters<typeof settles>[0]) =>
			settles(f) && !(active && isReplaceableLesson(f));
		const guards = (
			await listRuleMiningGuards(db, { organizationId: orgId }, ownerUserId)
		).filter(settlesWording);
		const covered = new Set(
			[...current.filter(settles), ...archived, ...guards]
				.filter((f) => !isReplaceableLesson(f))
				.flatMap((f) => evidenceIdsOf(f.metadata)),
		);
		// A team lesson stored for this topic holds one rule per line.
		const settledTexts = (rows: typeof guards) =>
			rows.flatMap((row) => {
				const texts = (active ? settledRuleTexts : managedRuleTexts)(row);
				return ownerUserId || row.topicKey !== topicKey
					? texts
					: texts.flatMap(rulesIn);
			});
		const blocked = settledTexts(guards);
		for (const event of topicEvents) {
			if (
				blocked.some((rule) => sameRule(rule, text(rec(event.metadata).answer)))
			)
				covered.add(event.id);
		}
		const [quoted] = buildDecisionLessons(topicEvents, covered);
		if (!quoted) continue;
		// The miner's earlier lessons of the same kind under this key are the ones
		// this replaces: a lesson that waits never touches one in use.
		const mined = current.filter(isReplaceableLesson);
		const replaced = mined.filter(
			(f) => (f.reviewStatus === "confirmed") === active,
		);
		const isHeld = (f: { metadata: unknown }) =>
			rec(rec(rec(f.metadata).learningFeed).evidence).state === "held";
		// Nothing new since the lesson for this scope: no churn. A quoted one is
		// rewritten once a distiller is available.
		const knownIds = new Set(
			(active ? replaced : mined.filter((f) => !isHeld(f))).flatMap((f) =>
				evidenceIdsOf(f.metadata),
			),
		);
		const undistilled =
			distill !== undefined &&
			replaced.some(
				(f) => rec(rec(f.metadata).learningFeed).distilled !== DISTILL_VERSION,
			);
		const held = replaced.some(isHeld);
		if (
			!held &&
			!undistilled &&
			quoted.metadata.evidenceEventIds.every((id) => knownIds.has(id))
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
				await closeUnreviewedFact(
					db,
					{ organizationId: orgId },
					old,
					`${NO_LASTING_RULE} ${topicKey}`,
					backgroundOrganizationMemoryRecorder(
						db,
						"learning-feed-miner",
						"invalidate",
					),
				);
			continue;
		}
		let sourcedRules = rules?.filter(({ sources }) => sources.length > 0);
		let decisions: string | null = null;
		if (!ownerUserId) {
			// An owner or admin may have decided on these words while the models
			// ran, or on a rule the answers lead to but do not spell out. One made
			// after this read stops the lesson when it is saved.
			decisions = await readTeamRuleDecisions(db, { organizationId: orgId });
			const latest = await listRuleMiningGuards(
				db,
				{ organizationId: orgId },
				null,
			);
			const settled = settledTexts(latest.filter(settlesWording));
			const isSettled = (words: string) =>
				settled.some((rule) => sameRule(rule, words));
			if (sourcedRules?.length) {
				sourcedRules = sourcedRules.filter(({ rule }) => !isSettled(rule));
				if (sourcedRules.length === 0) continue;
			}
			const cited = new Set(
				sourcedRules?.length
					? sourcedRules.flatMap(({ sources }) => sources.map((s) => s.id))
					: quoted.metadata.evidenceEventIds,
			);
			const said = topicEvents
				.filter((event) => cited.has(event.id))
				.map((event) => text(rec(event.metadata).answer));
			// The next run leaves out the answers a decision settled meanwhile.
			if (said.some(isSettled)) continue;
		}
		const lesson: DecisionLessonDraft = sourcedRules?.length
			? {
					...quoted,
					content: clip(
						[
							quoted.content.split("\n")[0]!,
							...sourcedRules.map(({ rule }) => `- ${rule}`),
						].join("\n"),
						FACT_CHARS,
					),
					metadata: {
						...quoted.metadata,
						evidenceEventIds: [
							...new Set(
								sourcedRules.flatMap(({ sources }) =>
									sources.map((source) => source.id),
								),
							),
						],
						distilled: DISTILL_VERSION,
					},
				}
			: quoted;
		const sourceHash = await sha256Hex(
			`${ownerUserId ?? ""}\n${lesson.content.toLowerCase()}`,
		);
		const same = held
			? undefined
			: await findFactBySourceHash(db, { organizationId: orgId }, sourceHash);
		// The same words that wait hold nothing back from a person's own answers.
		// Replaced ones no one reviewed hold back no lesson: people may go back.
		if (same && !wasReplacedUnreviewed(same)) {
			// A reworded rule keeps its first words' hash; those settle a person's
			// answers only if an owner or admin decided on them.
			const decided =
				!active ||
				!rec(same.metadata).managedRule ||
				settledRuleTexts(same).some(
					(rule) =>
						text(rule).toLowerCase() === text(lesson.content).toLowerCase(),
				);
			if (settles(same) && decided) continue;
			// Closing a waiting copy comes after: an agent may be editing it.
			const waits = active && same.reviewStatus === "pending";
			if (!waits && isReplaceableLesson(same)) replaced.push(same);
		}

		let routing: LessonRouting | undefined;
		// A waiting lesson stays with the team, where an owner or admin approves it.
		if (route && active) {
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
		const learningFeed: LearningFeedFactMetadata = {
			...lesson.metadata,
			...(routing ? { routing } : {}),
			...(active ? { autoConfirmed: true as const } : {}),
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
		const recorder = (action: "create" | "invalidate") =>
			backgroundOrganizationMemoryRecorder(db, "learning-feed-miner", action);
		const fact: NewMemoryFact & { sourceHash: string; topicKey: string } = {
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
			// Context only, never authority. One that waits is left out of
			// memory use too; approval sets its use policy.
			status: "active",
			reviewStatus: active ? "confirmed" : "pending",
			usePolicy: active
				? "requires_user_confirmation"
				: "do_not_inject_automatically",
			lastVerifiedAt: active ? now : null,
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
		};
		try {
			// A person may have reviewed a lesson while the models ran, or another
			// run saved one for this topic. That stands; the next run starts from it.
			const created = await replaceUnreviewedFacts(
				db,
				{ organizationId: orgId },
				fact,
				replaced,
				current.map((f) => f.id),
				decisions,
				`Superseded by ${factId} for topic ${topicKey}`,
				recorder("create"),
				recorder("invalidate"),
			);
			if (!created) continue;
		} catch (error) {
			if (!(error instanceof FactChangeBudgetExceeded)) throw error;
			result.budgetHit = true;
			return;
		}
		result.factsWritten++;
		if (tediId) result.factsRoutedToTedi++;
		const closed = new Set(replaced.map((old) => old.id));
		// Read only now: another run may have saved a waiting copy of these words
		// while the models ran. Once this lesson is in use, none can be added.
		const copies = active
			? await listWaitingCopies(db, { organizationId: orgId }, fact)
			: [];
		for (const copy of copies.filter(isReplaceableLesson))
			if (
				await invalidateFact(
					db,
					{ organizationId: orgId },
					copy.id,
					`Superseded by ${factId} for topic ${topicKey}`,
					recorder("invalidate"),
					copy,
				)
			)
				closed.add(copy.id);
		for (const oldId of closed) {
			await createEdge(
				db,
				{ organizationId: orgId },
				{
					id: crypto.randomUUID(),
					sourceFactId: factId,
					targetFactId: oldId,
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
export async function archiveStaleLessons(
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
		const archived = await updateFact(
			db,
			{ organizationId: orgId },
			fact.id,
			{
				archivedAt: now.toISOString(),
			},
			backgroundOrganizationMemoryRecorder(db, "learning-feed-miner", "update"),
			fact,
		);
		if (archived) result.factsArchived++;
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

export async function recordWorkFixes(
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
		const { recorded } = await recordLearningInteractionsBatch(db, [
			{
				organizationId: orgId,
				actorType: "service",
				actorId: LEARNING_FEED_PRODUCER,
				tediId: null,
				clientEventId: `${WORK_FIX_EVENT_PREFIX}${event.workItemId}`,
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
			},
		]);
		result.mistakeEventsRecorded += recorded;
	}
}

export async function proposeMistakeDirectives(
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
