import * as z from "zod";
import { DeckSourceWorkFactsSchema } from "./deck-priority";
import { ServedObjectiveSchema } from "./organization-purpose";
import { OutboundRecordSchema } from "./outbound";
import { WorkFactoryProjectionCursorSchema } from "./work-factory-projections";
import {
	LastRelatedDecisionSchema,
	WorkInteractionReplyDraftSchema,
} from "./work-interaction-decisions";
import {
	WorkInteractionKindSchema,
	WorkInteractionRequestSchema,
	WorkInteractionResponseSchema,
	WorkInteractionStateSchema,
} from "./work-interactions";
import { WORK_INTERACTION_PROMPT_MAX } from "../utils/work-interaction-text";
import { WorkItemDispositionSchema } from "./work-item-fields";

export const WorkInteractionUrgencySchema = z.enum(["now", "later"]);

export const WorkInteractionCursorSchema = WorkFactoryProjectionCursorSchema;

export const GetWorkInteractionInputSchema = z.strictObject({
	requestId: WorkInteractionRequestSchema.shape.id,
	responseCursor: WorkInteractionCursorSchema.optional().describe(
		"Opaque response-ledger cursor; omit to start with the newest bounded page.",
	),
	responseLimit: z.number().int().min(1).max(100).default(50),
});

/** A request seen while the person asked is away and a teammate covers. */
export const RequestCoverSchema = z.strictObject({
	awayUserId: z.string(),
	awayName: z.string(),
	coverUserId: z.string(),
	coverName: z.string(),
	until: z.iso.datetime(),
	covering: z
		.boolean()
		.describe("True when you are the covering teammate, not the person asked."),
	stays: z
		.string()
		.nullable()
		.describe(
			"Why only the person who is away can answer, or null when the covering teammate may answer.",
		),
});
export type RequestCover = z.infer<typeof RequestCoverSchema>;

export const GetWorkInteractionResultSchema = z.strictObject({
	cover: RequestCoverSchema.optional(),
	request: WorkInteractionRequestSchema,
	effectiveState: WorkInteractionStateSchema,
	canRespond: z.boolean(),
	canCancel: z.boolean(),
	questionGroup: z
		.strictObject({
			id: z.uuid(),
			decisionRecorded: z.boolean(),
			recipients: z.array(
				z.strictObject({
					requestId: WorkInteractionRequestSchema.shape.id,
					userId: z.string().min(1),
					hasReplied: z.boolean(),
					delegated: z.literal(true).optional(),
					state: WorkInteractionStateSchema,
				}),
			),
		})
		.optional()
		.describe(
			"The sender's view of each recipient's independent reply and request state.",
		),
	ownershipRecipients: z
		.array(
			z.object({
				id: z.string().min(1),
				label: z.string().min(1),
			}),
		)
		.optional()
		.describe(
			"Eligible recipients when the requester can send this proposal for its first owner.",
		),
	latestDraft: WorkInteractionReplyDraftSchema.nullable()
		.optional()
		.describe(
			"Newest tedi-drafted reply proposal, or null when none exists. A `review` draft is never sent automatically: answer with respond_to_work_interaction and cite it in metadata {draftId, draftOutcome: accepted|edited|replaced, editRatio}. An `auto` draft may be sent without review.",
		),
	resolvingResponse: WorkInteractionResponseSchema.optional().describe(
		"The saved response that resolved the request, even if it is outside the response page.",
	),
	responses: z.strictObject({
		data: z.array(WorkInteractionResponseSchema),
		nextCursor: WorkInteractionCursorSchema.nullable().describe(
			"Null when the interaction has no further response page.",
		),
		hasMore: z.boolean(),
	}),
});

export const WorkInteractionInboxRowSchema = z.strictObject({
	// Lists carry shortened text; get_work_interaction returns all of it.
	request: WorkInteractionRequestSchema.extend({
		prompt: WorkInteractionRequestSchema.shape.prompt.max(
			WORK_INTERACTION_PROMPT_MAX,
		),
	}),
	effectiveState: WorkInteractionStateSchema,
	canRespond: z.boolean(),
	canCancel: z.boolean(),
	cover: RequestCoverSchema.optional(),
	latestDraft: WorkInteractionReplyDraftSchema.nullable().optional(),
	outbound: OutboundRecordSchema.optional(),
	workItem: z
		.strictObject({
			id: z.uuid(),
			title: z.string(),
			projectId: z
				.uuid()
				.nullable()
				.describe("Nullable for Work Items that are not filed in a project."),
			disposition: WorkItemDispositionSchema.optional().describe(
				"Completed or cancelled Work means the ask was handled.",
			),
		})
		.nullable()
		.describe(
			"Null when the interaction is case- or project-scoped rather than Work Item-scoped.",
		),
	blockedWorkItems: z
		.array(z.strictObject({ id: z.uuid(), title: z.string() }))
		.optional()
		.describe(
			"Accepted Work held by this open question through its Work Item or active dependency edges.",
		),
	lastRelatedDecision: LastRelatedDecisionSchema.nullable().optional(),
	responseCount: z.number().int().nonnegative(),
	creatorHarness: z.string().nullable().optional(),
	askedBy: z
		.string()
		.max(200)
		.optional()
		.describe(
			'Who asked, in plain words: a tedi\'s name, "Claude Code session", "Onboarding", or "You".',
		),
	references: z
		.array(z.strictObject({ shortId: z.string(), title: z.string() }))
		.max(20)
		.optional()
		.describe("Work Item titles for the short ids the ask quotes."),
	objective: ServedObjectiveSchema.optional().describe(
		"The active objective the ask's Work serves; absent when none.",
	),
	sourceWork: DeckSourceWorkFactsSchema.optional().describe(
		"Deadline, risk and blocked Work of the ask's Work Item; absent when none. Ranks the ask.",
	),
});

// Keep the stored sort keys verbatim so a malformed row can still be a page boundary.
export const WorkInteractionInboxCursorSchema = z.strictObject({
	at: z.string(),
	id: z.string(),
});

export const ListWorkInteractionInboxInputSchema = z.strictObject({
	subjectSearch: z.string().trim().min(1).max(200).optional(),
	decisionKind: z
		.literal("approval")
		.optional()
		.describe(
			"Read typed approval requests independently of newer questions and status updates.",
		),
	states: z
		.array(WorkInteractionStateSchema)
		.min(1)
		.max(4)
		.optional()
		.describe(
			"Optional state filter; omission includes every effective interaction state.",
		),
	kinds: z
		.array(WorkInteractionKindSchema)
		.min(1)
		.max(4)
		.optional()
		.describe(
			"Optional interaction-kind filter; omission includes every kind.",
		),
	workItemId: z
		.uuid()
		.optional()
		.describe("Optional Work Item filter for a scoped interaction inbox."),
	projectId: z
		.uuid()
		.optional()
		.describe("Optional project filter for a scoped interaction inbox."),
	urgency: WorkInteractionUrgencySchema.optional().describe(
		'Optional triage filter: "now" lists interactions triaged as needing a human now; "later" lists every other interaction, including untriaged ones. Omission includes both.',
	),
	cursor: WorkInteractionInboxCursorSchema.optional().describe(
		"Opaque inbox continuation cursor; omit to read the newest page.",
	),
	limit: z
		.number()
		.int()
		.min(1)
		.max(100)
		.default(50)
		.describe("Maximum number of inbox requests per page: 100 (default: 50)."),
});

export const ListWorkInteractionOutboxInputSchema =
	ListWorkInteractionInboxInputSchema.extend({
		recentWithdrawals: z
			.boolean()
			.optional()
			.describe(
				"Only include requests withdrawn because their task changed or closed in the last seven days, newest withdrawal first. Use the cursor with the same filter.",
			),
	});

export const ListWorkInteractionInboxResultSchema = z.strictObject({
	data: z.array(WorkInteractionInboxRowSchema),
	nextCursor: WorkInteractionInboxCursorSchema.nullable().describe(
		"Null when the bounded interaction inbox has no further page.",
	),
	hasMore: z.boolean(),
	observedAt: z.iso.datetime(),
});

export const ListWorkInteractionCliInboxInputSchema =
	ListWorkInteractionInboxInputSchema.extend({
		states: z.array(z.literal("open")).length(1).default(["open"]),
		limit: z
			.number()
			.int()
			.min(1)
			.max(5)
			.default(5)
			.describe("Maximum number of CLI inbox rows per page: 5 (default: 5)."),
	});
export const WorkInteractionCliRequestSchema =
	WorkInteractionRequestSchema.omit({ metadata: true }).extend({
		prompt: z.string().max(800),
		promptComplete: z.boolean(),
	});
export const ListWorkInteractionCliInboxResultSchema =
	ListWorkInteractionInboxResultSchema.extend({
		data: z
			.array(
				WorkInteractionInboxRowSchema.extend({
					request: WorkInteractionCliRequestSchema,
					routedToLead: z.boolean().optional(),
					workItem: WorkInteractionInboxRowSchema.shape.workItem
						.unwrap()
						.extend({ title: z.string().max(500) })
						.nullable(),
				}),
			)
			.max(5),
	});
