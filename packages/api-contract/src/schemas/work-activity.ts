import * as z from "zod";
import {
	JsonRecordSchema,
	WorkItemDispositionSchema,
	WorkItemKindSchema,
	WorkPrincipalTypeSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { PersonalAgentContributionSchema } from "./personal-agent-inbound";

export const WorkEventSchema = z.object({
	sequence: z.number().int().positive(),
	id: z.string().min(1).max(300),
	orgId: z.uuid(),
	workItemId: z.uuid(),
	attemptId: z.uuid().nullable(),
	eventType: z.string().trim().min(1).max(100),
	actorType: WorkPrincipalTypeSchema,
	actorId: z.string().max(300),
	actorSessionId: z.string().max(300).nullable(),
	payload: JsonRecordSchema,
	occurredAt: z.iso.datetime(),
});

export const WorkActivityCursorSchema = z
	.object({
		at: z.iso.datetime(),
		id: z.string().min(1).max(300),
	})
	.strict();

// =============================================================================
// Activity feed — the org-wide append-only board-event stream (Agents lens +
// session swimlane). Each event carries its agent session for fleet grouping.
// =============================================================================

/**
 * How a terminal event settled its item. Present only on settlement events.
 * `mode` is the audited path (a verified commit, a hand close, or a human
 * override); `commitSha` is the proof when one exists.
 */
export const WorkActivitySettlementSchema = z.object({
	mode: z.string(),
	commitSha: z.string().nullable(),
});

/**
 * The Work Item's own commit behind a `work.went_live` event. Present only when
 * the deployment observer recorded it, never inferred from other commits.
 */
export const WorkActivitySourceRevisionSchema = z.object({
	commitSha: z.string().regex(/^[a-f0-9]{40}$/),
	surface: z
		.string()
		.describe(
			"What the observed deploy covered, for example all, api or desktop.",
		),
	repository: z
		.string()
		.regex(/^[\w.-]+\/[\w.-]+$/)
		.nullable()
		.describe("GitHub owner/name, or null when it was not recorded."),
	url: z
		.url()
		.nullable()
		.describe(
			"GitHub page for this commit, or null when the repository was not recorded. Link it as returned; do not guess a repository.",
		),
});
export type WorkActivitySourceRevision = z.infer<
	typeof WorkActivitySourceRevisionSchema
>;

export const DelegationFyiSchema = z.object({
	classId: z.string(),
	homeRunId: z.string(),
	childRunId: z.string(),
	tediId: z.string(),
	tediName: z.string(),
	task: z.string(),
	outcome: z.string(),
});

export const TEDIS_FEED_ACTOR_TYPES = [
	"tedi",
	"agent",
	"external_agent",
] as const;
// Give the filtered timeline more history per read than the ranked feed.
export const TEDIS_FEED_PAGE_SIZE = 100;
export const HIDDEN_WORK_FEED_EVENTS =
	/heartbeat|lease.renewed|^attempt\.(settled|finished)$/;

export const DelegationAutonomyFeedbackInputSchema = z.object({
	id: z.uuid(),
	eventId: z.string().min(1).max(1000),
});
export const DelegationAutonomyFeedbackResultSchema = z.object({
	classId: z.string(),
	requiresHumanApproval: z.literal(true),
});

export const WorkActivityEventSchema = z.object({
	isReply: z.boolean().optional(),
	delegationFyi: DelegationFyiSchema.optional(),
	id: z.string(),
	workItemId: z.string(),
	workItemTitle: z.string(),
	workItemUrl: z
		.url()
		.optional()
		.describe(
			"Tedix OS page for this Work Item, the same page Recent evidence opens in Desktop. Link it as returned; do not build a Work link from the ID.",
		),
	workItemDisposition: WorkItemDispositionSchema,
	workItemKind: WorkItemKindSchema.optional(),
	eventType: z.string(),
	authorType: z.string(),
	authorId: z.string().nullable(),
	agentSession: z.string().nullable(),
	agentHarness: z.string().nullable(),
	settlement: WorkActivitySettlementSchema.nullable(),
	sourceRevision: WorkActivitySourceRevisionSchema.optional().describe(
		"Only on work.went_live events: this Work Item's commit that the observed deploy contained. It may differ from the deployed head and does not show what is serving now. When absent, say the source revision is not recorded; a settlement or other commit is not proof of deployment.",
	),
	personalAgentContribution: PersonalAgentContributionSchema.optional(),
	body: z.string(),
	createdAt: z.string(),
});
export type WorkActivityEvent = z.infer<typeof WorkActivityEventSchema>;

export const WORK_INSIGHT_METRICS = {
	"work.went_live": "Changes released",
	"work.landed": "Changes saved",
	"work.completed": "Tasks closed",
	"attempt.started": "Runs started",
	"work.review_failed": "Reviews failed",
	"work.reopened": "Tasks reopened",
} as const;

export const WORK_INSIGHT_COUNTS_SCOPE =
	"These counts cover recorded activity on Work you can open, within the selected filters.";

export function buildInsightCards(
	totals: { eventType: string; count: number }[],
	eventTypes?: string[],
) {
	const counts = new Map(
		totals.map(({ eventType, count }) => [eventType, count]),
	);
	return Object.entries(WORK_INSIGHT_METRICS)
		.filter(
			([eventType]) => !eventTypes?.length || eventTypes.includes(eventType),
		)
		.map(([eventType, label]) => ({
			eventType,
			label,
			count: counts.get(eventType) ?? 0,
		}));
}

const InsightRangeSchema = z
	.strictObject({
		from: z.iso.datetime(),
		until: z.iso.datetime(),
		actorId: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Who the report is about: an actor ID, a tedi's name or slug, a member's name or full email address, or an external agent's name or key. Pass the name the person used; insightReportUrl then carries the resolved ID. A name that matches several is refused with the names and IDs: ask one short question with those names. A name that matches nobody is refused: say so and never report zeros.",
			),
	})
	.refine(({ from, until }) => {
		const span = Date.parse(until) - Date.parse(from);
		return span > 0 && span <= 32 * 86400000;
	}, "Choose a positive interval up to 32 days");

export const ListWorkActivityInputSchema = z
	.object({
		insights: InsightRangeSchema.optional().describe(
			"Work Insights uses UTC timestamps: from is inclusive, until is exclusive, up to 32 days. Use insightCards for the six named Desktop totals, including zeros, and insightReportUrl to link to a whole-day report. If insightCountsScope is returned, include its wording when reporting counts and use insightReportUrl as a link when available. If insightReportNotice is returned, explain it and always include insightReportUrl as a link, so chat can show the person their own chart; do not state, estimate or add up counts. Link each example with its event workItemUrl, and a Changes released example with its sourceRevision.url when present. Leave eventTypes unset for all six cards. Filter by projectId, objectiveId or insights.actorId. Counts are events, not unique tasks, and are independent of the evidence page limit.",
		),
		cursor: WorkActivityCursorSchema.optional(),
		afterSequence: z
			.number()
			.int()
			.min(0)
			.max(Number.MAX_SAFE_INTEGER)
			.optional()
			.describe(
				"Forward polling checkpoint: return matching events in ledger sequence order after this position. Start at 0 to replay, then persist nextSequence after processing the page. Keep the same filters; cannot combine with cursor.",
			),
		// Scope to one Work Item's own history. Callers building a per-item
		// audit trail passed this long before it existed, and a non-strict
		// object silently dropped it — the caller then reasonably believed an
		// org-wide feed was one item's history.
		workItemId: z
			.uuid()
			.optional()
			.describe(
				"Scope the feed to one Work Item's own history. Absent keeps the org-wide board feed, which is the established behavior every existing caller depends on.",
			),
		projectId: z.uuid().optional(),
		objectiveId: z
			.uuid()
			.optional()
			.describe(
				"Scope to the latest activity across all Work linked to this objective, before limiting.",
			),
		// Capped: passed straight into an unchunked inArray; keep well under D1's
		// 100 bound-param limit.
		eventTypes: z
			.array(z.string().max(100))
			.max(50)
			.optional()
			.describe(
				"Optional event filter. Omit for all six Work Insights cards. A nonempty list limits the cards to matching types; insightTotals also includes any other requested types, with zeros.",
			),
		feedActor: z
			.literal("tedis")
			.optional()
			.describe(
				"Return only activity shown by the Updates → Tedis filter, including outside agents and delegation notices. Omit for the raw activity ledger or Insights.",
			),
		limit: z.number().int().min(1).max(300).optional(),
	})
	// Strict for the same reason the Work Item list is: a dropped filter is
	// indistinguishable from an honest empty scope at the call site.
	.strict()
	.refine(
		(input) => !input.insights || input.afterSequence === undefined,
		"Insights do not support forward polling",
	)
	.refine(
		(input) => !input.insights || !input.feedActor,
		"Insights do not support Updates actor filtering",
	)
	.refine(
		(input) => input.cursor === undefined || input.afterSequence === undefined,
		{ message: "cursor and afterSequence are mutually exclusive" },
	);
export type ListWorkActivityInput = z.infer<typeof ListWorkActivityInputSchema>;

export const ListWorkActivityResultSchema = z.object({
	insightCards: z
		.array(
			z.object({
				eventType: z.string(),
				label: z.string(),
				count: z.number().int().nonnegative(),
			}),
		)
		.optional()
		.describe("The named Desktop Work Insights totals, including zeros."),
	insightReportUrl: z
		.url()
		.optional()
		.describe(
			"Desktop Work Insights overview for the same whole UTC days, project, goal and actor. Omitted when Desktop cannot represent the range or Work Item scope. The overview shows all six cards.",
		),
	insightCountsScope: z
		.literal(WORK_INSIGHT_COUNTS_SCOPE)
		.optional()
		.describe("Include this wording in the reply when reporting the counts."),
	insightReportNotice: z
		.string()
		.optional()
		.describe(
			"Present when the person asking can see more projects than the answering tedi. Nothing was counted: the empty events list does not mean there was no activity.",
		),
	insightTotals: z
		.array(
			z.object({
				eventType: z.string(),
				count: z.number().int().nonnegative(),
			}),
		)
		.optional(),
	insights: z
		.array(
			z.object({
				eventType: z.string(),
				bucket: z.number().int().min(0).max(11),
				count: z.number().int().positive(),
			}),
		)
		.optional(),
	events: z.array(WorkActivityEventSchema),
	truncated: z.boolean(),
	nextCursor: WorkActivityCursorSchema.nullable().optional(),
	nextSequence: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER)
		.optional()
		.describe(
			"Present for forward polling, including empty pages. Save only after processing every event; poll immediately while truncated, otherwise back off. Scoped to this organization and the unchanged filters, not a receipt of execution.",
		),
});
