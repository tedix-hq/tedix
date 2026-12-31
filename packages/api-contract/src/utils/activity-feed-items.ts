import type * as z from "zod";
import {
	HIDDEN_WORK_FEED_EVENTS,
	type WorkActivityEvent,
} from "@tedix/api-contract/schemas/work-activity";
import type { WorkAttemptProjectionSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import {
	DeckCurationStateSchema,
	type DeckRetirementReason,
} from "../schemas/deck-curation";
import type { DeckPipelineStatus } from "../schemas/deck-pipeline";
import type { LearningInteractionEvent } from "../schemas/learning-feedback";
import type { ActivityFeedItem } from "../schemas/os-activity-feed";
import type { PersonalAgentContribution } from "../schemas/personal-agent-inbound";
import type { WorkApprovalInboxRowSchema } from "../schemas/work-approvals";
import type { WorkInteractionInboxRowSchema } from "../schemas/work-interaction-queries";
import { DEFAULT_FEED_COPY, safeSource, type FeedCopy } from "./activity-feed";
import {
	decisionEnvelope,
	machineText,
	plainFeedText,
	plainHeadline,
	plainReceipt,
	readableLead,
	readableOutcome,
	resultOutcome,
	sentence,
	sessionHarness,
	workActorReference,
} from "./activity-feed-text";
import { cardIsDue } from "./card-schedule";
import { informationalCapture } from "./deck-ask";
import { deckWeekOneVerdicts } from "./deck-pipeline";

const reactions: ActivityFeedItem["reactions"] = [
	"more",
	"why",
	"mute",
	"comment",
	"work",
];

export function workSource(id: string) {
	return `/work/items/${id}`;
}

function base(
	id: string,
	at: string,
	projectId: string | null,
	workItemId: string | null,
): ActivityFeedItem {
	return {
		id,
		at,
		projectId,
		workItemId,
		tediId: null,
		actor: "Tedix",
		sentence: "",
		source: workItemId ? workSource(workItemId) : "",
		kind: "work",
		classId: "work",
		importance: "normal",
		dueAt: null,
		needsAction: false,
		stalled: false,
		done: false,
		explanation: "",
		reactions,
	};
}

/**
 * The display identity of a server-stamped personal-agent contribution: the
 * agent, its configured logo, whom it represents and where the finding came from.
 */
export function personalAgentActorFields(c: PersonalAgentContribution) {
	return {
		contributor: {
			id: c.sourceAgentId,
			displayName: c.sourceAgentName,
			representedUserId: c.representedUserId,
			...(c.imageUrl ? { imageUrl: c.imageUrl } : {}),
		},
		source: {
			channel: c.sourceChannel,
			capturedAt: c.capturedAt,
			evidenceUrl: c.evidenceUrl,
			externalFindingId: c.externalFindingId,
		},
	};
}

export function workFeedItems(
	events: WorkActivityEvent[],
	projectId: string | null,
	names: ReadonlyMap<string, string> = new Map(),
	copy: FeedCopy = DEFAULT_FEED_COPY,
): ActivityFeedItem[] {
	const actors: Record<string, string> = copy.actors;
	const workEvents: Record<string, string> = copy.workEvents;
	return events
		.filter((e) => !HIDDEN_WORK_FEED_EVENTS.test(e.eventType))
		.map((e) => ({
			...base(`work:${e.id}`, e.createdAt, projectId, e.workItemId),
			...(e.delegationFyi
				? {
						autonomyFeedback: {
							eventId: e.id,
							classId: e.delegationFyi.classId,
						},
					}
				: {}),
			actor:
				e.personalAgentContribution?.sourceAgentName ??
				(e.authorType === "external_agent"
					? actors[e.agentHarness ?? ""]
					: undefined) ??
				names.get(`${e.authorType}:${e.authorId}`) ??
				actors[e.authorType] ??
				copy.actors.system ??
				"Tedix",
			actorIdentity: {
				type: e.authorType,
				id: e.authorId,
				harness: e.agentHarness,
				...(e.personalAgentContribution
					? personalAgentActorFields(e.personalAgentContribution)
					: {}),
			},
			tediId:
				e.delegationFyi?.tediId ??
				(e.authorType === "tedi" ? e.authorId : null),
			personalAgentContribution: e.personalAgentContribution,
			kind: e.personalAgentContribution?.kind === "fyi" ? "signal" : "work",
			sentence: sentence(
				e.delegationFyi
					? plainFeedText(
							`Delegated “${plainFeedText(e.delegationFyi.task, copy).slice(0, 100)}” to ${
								plainFeedText(e.delegationFyi.tediName, copy) ||
								names.get(`tedi:${e.delegationFyi.tediId}`) ||
								copy.actors.tedi ||
								"Tedi"
							}: ${copy.delegationOutcomes[e.delegationFyi.outcome] ?? e.delegationFyi.outcome}.`,
							copy,
						)
					: e.body !== e.eventType &&
						  e.body.length <= 180 &&
						  ((e.authorType === "user" && !e.agentHarness) ||
								!machineText(e.body)) &&
						  /\p{L}/u.test(sentence(e.body)) &&
						  !/[`\n]|https?:|[a-f\d]{8,}|(?:session|codex|claude-code)\s*(?:·|waiting:)|\b(?:SHA|D1|Attempt)\b/i.test(
								e.body,
						  )
						? (plainHeadline(e.body, copy) ??
							`${plainFeedText(e.workItemTitle, copy) || e.workItemTitle} ${workEvents[e.eventType] ?? copy.workUpdated}.`)
						: (e.body !== e.eventType && readableLead(e.body, copy)) ||
							`${plainFeedText(e.workItemTitle, copy) || e.workItemTitle} ${workEvents[e.eventType] ?? copy.workUpdated}.`,
			),
			classId: e.isReply
				? "work:reply"
				: (e.delegationFyi?.classId ?? `work:${e.eventType}`).slice(0, 100),
			done: ["completed", "cancelled"].includes(e.workItemDisposition),
			stalled: /blocked|expired|failed/.test(e.eventType),
			importance: e.personalAgentContribution
				? "normal"
				: e.workItemKind === "incident" &&
					  !["completed", "cancelled"].includes(e.workItemDisposition)
					? "critical"
					: /blocked|failed/.test(e.eventType)
						? "high"
						: "low",
			explanation: [
				e.personalAgentContribution
					? `From ${e.personalAgentContribution.sourceAgentName}, for you. ${e.personalAgentContribution.kind === "fyi" ? "FYI" : "Proposal"}; no action executed. Source: ${e.personalAgentContribution.evidenceUrl}`
					: null,
				e.body === e.eventType ? null : e.body,
				copy.workExplanation,
			]
				.filter(Boolean)
				.join("\n\n"),
		}));
}

export function resultFeedItems(
	rows: z.infer<typeof WorkAttemptProjectionSchema>[],
	copy: FeedCopy = DEFAULT_FEED_COPY,
): ActivityFeedItem[] {
	return rows
		.filter((r) => r.attempt.outcome !== null)
		.map(({ attempt: a, workItem: w }) => {
			const outcome = resultOutcome(a);
			const title = plainFeedText(w.title, copy) || w.title;
			return {
				...base(
					`attempt:${a.id}`,
					a.finishedAt ?? a.startedAt,
					w.projectId,
					w.id,
				),
				kind: "result",
				classId: `${a.executorType}:result:${a.outcome}`,
				actor:
					a.executorType === "tedi"
						? (copy.actors.tedi ?? "Tedi")
						: sessionHarness(a.metadata.agentHarness, a.externalSessionKey) ===
							  "claude-code"
							? "Claude"
							: sessionHarness(
										a.metadata.agentHarness,
										a.externalSessionKey,
								  ) === "codex"
								? "Codex"
								: sessionHarness(
											a.metadata.agentHarness,
											a.externalSessionKey,
									  ) === "devin"
									? "Devin"
									: (copy.actors.external_agent ?? "Project team"),
				actorIdentity: workActorReference(
					a.executorType,
					a.executorId,
					a.metadata,
					a.externalSessionKey,
				),
				tediId: a.executorType === "tedi" ? a.executorId : null,
				resultOutcome: outcome,
				sentence: sentence(
					readableOutcome(a.metadata.feedSentence, copy) ??
						readableOutcome(a.summary, copy) ??
						(outcome === "partial"
							? copy.partlyDone(title)
							: `${title} — ${outcome === "failed" ? copy.didntFinish : (copy.outcomes[a.outcome as keyof typeof copy.outcomes] ?? copy.workUpdated)}.`),
				),
				attachment: {
					title: title.slice(0, 200),
					summary: readableOutcome(a.summary, copy)?.slice(0, 300),
				},
				importance:
					a.outcome === "failed"
						? "high"
						: a.outcome === "succeeded"
							? "normal"
							: "low",
				stalled:
					a.outcome !== "succeeded" &&
					a.outcome !== "landed_unverified" &&
					a.outcome !== "waiting_on_user",
				done: a.outcome === "succeeded",
				explanation: [plainReceipt(a.summary, copy), copy.resultExplanation]
					.filter(Boolean)
					.join("\n\n"),
			};
		});
}

export function decisionFeedItems(
	rows: z.infer<typeof WorkInteractionInboxRowSchema>[],
	now = new Date(),
	timeZone?: string,
): ActivityFeedItem[] {
	return rows
		.filter(
			(row) =>
				row.effectiveState !== "open" || cardIsDue(row.request, now, timeZone),
		)
		.map(({ request: r, effectiveState, workItem, askedBy }) => {
			const decision = decisionEnvelope(r.metadata);
			const update = informationalCapture(r.metadata);
			return {
				...base(
					`decision:${r.id}`,
					r.resolvedAt ?? r.requestedAt,
					r.projectId ?? workItem?.projectId ?? null,
					r.workItemId,
				),
				kind: update ? "signal" : "decision",
				classId:
					decision?.classId ??
					(typeof r.metadata?.decisionClass === "string"
						? r.metadata.decisionClass
						: r.kind),
				actor: askedBy ?? "Tedi",
				tediId:
					typeof r.metadata?.proposerTediId === "string"
						? r.metadata.proposerTediId
						: null,
				sentence: sentence(
					update && r.metadata.source === "lane-dispatch-blocker"
						? "Optional step left for later"
						: (decision?.proposal ?? r.subject),
				),
				source: `/work/interactions/${r.id}`,
				needsAction: !update && effectiveState === "open",
				done: effectiveState !== "open",
				dueAt: r.dueAt,
				importance: !update && effectiveState === "open" ? "high" : "normal",
				explanation: decision?.reasoning ?? r.prompt,
				decision: update ? undefined : (decision ?? undefined),
			};
		});
}

const RETIREMENT_LABELS: Record<DeckRetirementReason, string> = {
	already_decided: "Already decided",
	expired: "Expired",
	handled_elsewhere: "Handled elsewhere",
	superseded: "Superseded",
	no_longer_relevant: "No longer relevant",
	duplicate: "Duplicate",
	reviewed: "Reviewed",
	not_useful: "Not useful",
};

/** Deck cards retired without an answer in the last day, shown as handled updates. */
export function retiredDeckFeedItems(
	rows: z.infer<typeof WorkInteractionInboxRowSchema>[],
	now = new Date(),
): ActivityFeedItem[] {
	const since = now.getTime() - 24 * 3_600_000;
	return rows.flatMap(({ request: r, effectiveState, workItem }) => {
		const curation = DeckCurationStateSchema.safeParse(r.metadata?.curation);
		const at = r.resolvedAt ?? r.requestedAt;
		if (
			effectiveState !== "cancelled" ||
			!curation.success ||
			!curation.data.retirement ||
			!(Date.parse(at) >= since)
		)
			return [];
		const label = RETIREMENT_LABELS[curation.data.retirement.reason];
		const evidence = curation.data.evidenceRefs.find(safeSource);
		return [
			{
				...base(
					`retired:${r.id}`,
					at,
					r.projectId ?? workItem?.projectId ?? null,
					curation.data.retirement.workItemId ?? r.workItemId,
				),
				kind: "result" as const,
				classId: "deck_retired",
				sentence: sentence(`Retired (${label.toLowerCase()}): ${r.subject}`),
				source: evidence ?? `/work/interactions/${r.id}`,
				done: true,
				explanation: `${label}. ${curation.data.reason}`,
				// Retiring never answered the card, so restoring its prior revision is a real reversal.
				...(curation.data.revision && curation.data.revision > 1
					? {
							internalDecisionUndo: {
								requestId: r.id,
								expectedRequestVersion: r.version,
								expectedRevision: curation.data.revision,
								restoreRevision: curation.data.revision - 1,
							},
						}
					: {}),
			},
		];
	});
}

/** The Deck curator has not cleaned for too long: an ops alarm in the Feed. */
export function deckPipelineFeedItems(
	status: DeckPipelineStatus | null | undefined,
	now = new Date(),
): ActivityFeedItem[] {
	const items: ActivityFeedItem[] = [];
	const metrics = status?.metrics;
	if (metrics?.morning) {
		const v = deckWeekOneVerdicts(metrics);
		const pct =
			v.notUsefulRate.value === null
				? "no swipes yet"
				: `${Math.round(v.notUsefulRate.value * 100)}% not useful (${v.notUsefulRate.verdict.replace("_", "-")})`;
		items.push({
			...base(
				`deck-pipeline:metrics:${metrics.morning.date}`,
				status!.lastCleanedAt ?? now.toISOString(),
				null,
				null,
			),
			kind: "result" as const,
			classId: "deck_pipeline_metrics",
			sentence: sentence(
				`Decisions today: ${v.liveCards.value} cards at 08:30 (${v.liveCards.verdict.replace("_", "-")}), ${pct}, ${v.wrongRemovals.value} wrong removals (${v.wrongRemovals.verdict.replace("_", "-")})`,
			),
			source: "/work?tab=needs-you&type=decisions",
			done: true,
			explanation:
				"Week-1 targets: at most 10 cards at 08:30 (more than 15 is a no-go), at most 25% of shown cards not useful (over 40% is a no-go), no wrong removal of a protected card and at most 5% overall.",
		});
	}
	if (!status?.stale) return items;
	const last = status.lastCleanedAt
		? `Last cleaned ${status.lastCleanedAt.slice(11, 16)} UTC.`
		: "It has never run.";
	return [
		...items,
		{
			...base("deck-pipeline:stale", now.toISOString(), null, null),
			kind: "result" as const,
			classId: "deck_pipeline_stale",
			importance: "high" as const,
			sentence: sentence(
				`Decisions cleanup has not run for over ${status.staleAfterHours} h`,
			),
			source: "/work?tab=needs-you&type=decisions",
			explanation: `${last} Expired, finished and duplicate cards stay in Decisions until the 15-minute sweep runs again.`,
			stalled: true,
		},
	];
}

export function approvalFeedItems(
	rows: z.infer<typeof WorkApprovalInboxRowSchema>[],
	now = new Date(),
	timeZone?: string,
): ActivityFeedItem[] {
	return rows
		.filter(
			(row) =>
				row.effectiveStatus !== "pending" ||
				cardIsDue(row.proposal, now, timeZone),
		)
		.map(({ proposal: p, effectiveStatus, workItem: w }) => ({
			...base(
				`approval:${p.id}`,
				p.resolvedAt ?? p.requestedAt,
				w.projectId,
				w.id,
			),
			kind: "approval",
			classId: `approval:${p.action}`,
			actor: "Approval",
			sentence: sentence(
				`${w.title}: ${effectiveStatus === "pending" ? p.requestRationale : effectiveStatus}`,
			),
			needsAction: effectiveStatus === "pending",
			done: effectiveStatus !== "pending",
			dueAt: p.expiresAt,
			importance: effectiveStatus === "pending" ? "high" : "normal",
			explanation: p.requestRationale,
		}));
}

export function correctionFeedItems(
	events: LearningInteractionEvent[],
	copy: FeedCopy = DEFAULT_FEED_COPY,
): ActivityFeedItem[] {
	return events
		.filter(
			(e) =>
				e.eventKind === "edited" &&
				typeof e.metadata?.answer === "string" &&
				(typeof e.metadata?.source === "string" ||
					e.targetType === "work_interaction"),
		)
		.map((e) => ({
			...base(
				`correction:${e.id}`,
				e.occurredAt,
				typeof e.metadata?.projectId === "string" ? e.metadata.projectId : null,
				typeof e.metadata?.workItemId === "string"
					? e.metadata.workItemId
					: null,
			),
			kind: "correction",
			classId: "correction",
			actor: "You",
			actorIdentity: { type: e.actorType, id: e.actorId },
			sentence: sentence(String(e.metadata?.answer)),
			source:
				typeof e.metadata?.source === "string"
					? e.metadata.source
					: `/work/interactions/${e.targetId}`,
			explanation: copy.correctionExplanation,
		}));
}
