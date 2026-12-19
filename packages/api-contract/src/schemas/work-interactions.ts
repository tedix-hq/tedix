import * as z from "zod";
import {
	AGENT_ADDRESSED_MESSAGES,
	agentAddressedIssue,
} from "../utils/agent-addressed-text";
import { CARD_SECRET_MESSAGE, containsCardSecret } from "../utils/card-secrets";
import { AgentReplyDeliveryGateResultSchema } from "./agent-reply-delivery-gate";
import { BoundedJsonObjectSchema } from "./bounded-json";
import { OutboundRecordSchema } from "./outbound";
import { ServedObjectiveSchema } from "./organization-purpose";
import { DeckSourceWorkFactsSchema } from "./deck-priority";
import {
	CredentialWorkActorTypeSchema,
	WorkItemDispositionSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";

export const WORK_PROPOSAL_SCHEMA = "tedix.work-proposal.v1";
/** An agent session's captured turn; its one-line need is triaged server-side. */
export const DECISION_CAPTURE_SCHEMA = "tedix.decision-capture.v1";

export const ProposedWorkSchema = z
	.strictObject({
		title: z.string().trim().min(1).max(300),
		description: z.string().max(8_000).optional(),
		sourceIntentId: z.string().trim().min(1).max(300),
	})
	.describe("Work to create once the addressed user accepts the proposal.");

const ProposalBriefSchema = z
	.string()
	.trim()
	.min(10)
	.max(2_000)
	.describe("What Tedix does first, in the member's words.");

/** What Tedix starts as soon as the member accepts the proposal. */
export const ProposalStartSchema = z
	.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("delegate"),
			brief: ProposalBriefSchema,
			tedi: z
				.string()
				.trim()
				.min(1)
				.max(200)
				.optional()
				.describe("Tedi id or slug; omit for the organization's default."),
		}),
		z.strictObject({
			kind: z.literal("factory"),
			brief: ProposalBriefSchema,
			name: z.string().trim().min(2).max(60).optional(),
		}),
		z.strictObject({
			kind: z.literal("doc"),
			brief: ProposalBriefSchema,
			workspaceId: z
				.uuid()
				.optional()
				.describe("The member's Workspace; omit to leave the draft unfiled."),
		}),
	])
	.describe(
		"delegate hands the new Work to a tedi; factory plans a factory for the member to switch on; doc drafts a document.",
	);
export type ProposalStart = z.infer<typeof ProposalStartSchema>;

export const WorkProposalMetadataSchema = z
	.object({
		schema: z.literal(WORK_PROPOSAL_SCHEMA),
		proposal: z.strictObject({
			key: z.string().min(1).max(200),
			projectId: z.uuid().optional().describe("Omit to leave Work unfiled."),
			parentWorkItemId: z.uuid().optional().describe("Existing parent Work."),
			item: ProposedWorkSchema,
			children: z.array(ProposedWorkSchema).max(25).default([]),
			start: ProposalStartSchema.optional().describe(
				"Omit to only create the Work on accept.",
			),
		}),
	})
	.describe("Handoff proposal; additional evidence keys are ignored.");
export type WorkProposal = z.infer<
	typeof WorkProposalMetadataSchema
>["proposal"];

export const WorkInteractionKindSchema = z.enum([
	"question",
	"input",
	"handoff",
	"coordination",
]);
export const WorkInteractionStateSchema = z.enum([
	"open",
	"resolved",
	"cancelled",
	"expired",
]);
export const WorkInteractionResponseKindSchema = z.enum([
	"answer",
	"input_provided",
	"handoff_accepted",
	"handoff_declined",
	"coordination_update",
]);
export const WorkInteractionTargetTypeSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
]);

export const WorkInteractionUrgencySchema = z.enum(["now", "later"]);

export const WorkInteractionCursorSchema = WorkFactoryProjectionCursorSchema;

export const RouteWorkOwnershipRequestInputSchema = z.strictObject({
	requestId: z.uuid(),
	expectedRequestVersion: z.number().int().positive(),
	recipientId: z
		.string()
		.min(1)
		.optional()
		.describe(
			"Active organization owner or admin to receive the request. Omit to use the default recipient.",
		),
});

export const ReadOwnershipDeliveryInputSchema =
	RouteWorkOwnershipRequestInputSchema.pick({ requestId: true });
export const OwnershipDeliverySchema = z.object({
	requestId: z.uuid(),
	workItemId: z.uuid(),
	version: z.number().int().positive(),
	recipientId: z.string().min(1),
	recipientName: z.string().nullable(),
	recipientRole: z.enum(["owner", "admin"]),
	routedAt: z.string().datetime(),
	nextAction: z.string().min(1),
});

export const DelegateWorkInteractionInputSchema = z.strictObject({
	requestId: z.uuid(),
	expectedRequestVersion: z.number().int().positive(),
	tediId: z.uuid(),
});

export const DelegateWorkInteractionToStewardInputSchema = z.strictObject({
	requestId: z.uuid(),
	expectedRequestVersion: z.number().int().positive(),
	reason: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.describe("Why the person hands the ask over, e.g. its priority reason."),
});

export const WorkInteractionConditionSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("blocker_resolved"), workItemId: z.uuid() }),
	z.strictObject({ kind: z.literal("ci_green"), workItemId: z.uuid() }),
]);

const metadataSchema = BoundedJsonObjectSchema.describe(
	"Machine asks may declare metadata.resolveWhen as {kind: 'blocker_resolved' | 'ci_green', workItemId}: a completed blocker Work or a recovered repository CI observation closes the ask with a note. Human-created asks are never closed by this condition. Decision facts must include decisionSources (or decisionDeck.sources): 1-10 observed versions. Work: {kind:'work',id,version,commentCount}; email: {kind:'email_thread',id,tediId,updatedAt,lastMessageAt,messageCount}; output: {kind:'output',id,revisionId,title?,slide?}. Include the file title and the one-based slide number when asking about a particular slide. Read every cited source first. Changed, missing or unsupported sources withhold the card and block its answer. One-way decisions and decisions involving data, money or messages require sources. Refresh the facts and create a new card when a source changes. An agent ask for a person is returned with 422 unless it carries your recommendation (metadata.recommendation or metadata.decisionDeck.recommendation) and evidence (metadata.evidenceRefs, a Work Item or a source link); an ask that is a task for the person, not a decision, also needs metadata.ownerTask with presence (login, mfa or consent), exact steps and estimatedMinutes.",
);

export const SnoozeWorkInteractionInputSchema = z.strictObject({
	requestId: z.uuid(),
	expectedVersion: z.number().int().positive(),
	until: z.iso
		.datetime()
		.describe(
			"Wake time chosen by the addressed person; must be in the future.",
		),
});

export const LastRelatedDecisionSchema = z.strictObject({
	requestId: z.uuid(),
	subject: z.string(),
	body: z.string(),
	decidedAt: z.iso.datetime(),
});

// Owner-update interactions reuse the comment ID, including decision answers.
// System questions keyed per Work keep their stored composite IDs: a lane
// failure-limit request per Work version, and the retired overdue-review card.
const WorkInteractionRequestIdSchema = z.union([
	z.uuid(),
	z.templateLiteral([
		"decision-answer:",
		z.uuid(),
		":",
		z.union([z.uuid(), z.literal("not-useful")]),
	]),
	z.templateLiteral([
		z.union([
			z.literal("lane-failure-limit:"),
			z.literal("lane-failure-decision:"),
		]),
		z.uuid(),
		":",
		z.number().int().positive(),
	]),
	z.templateLiteral(["review-overdue:", z.uuid(), ":", z.iso.datetime()]),
]);

export const WorkInteractionRequestSchema = z.strictObject({
	id: WorkInteractionRequestIdSchema,
	orgId: z.uuid(),
	workItemId: z
		.uuid()
		.nullable()
		.describe(
			"Set only when the interaction is scoped directly to a Work Item.",
		),
	caseId: z
		.uuid()
		.nullable()
		.describe(
			"Set only when the interaction is scoped directly to an epic (a Work case).",
		),
	projectId: z
		.uuid()
		.nullable()
		.describe("Set only when the interaction is scoped directly to a project."),
	kind: WorkInteractionKindSchema,
	subject: z.string().trim().min(1).max(300),
	prompt: z.string().trim().min(1).max(20_000),
	requestedFromType: WorkInteractionTargetTypeSchema,
	requestedFromId: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.describe("Identifies the concrete principal requested to respond."),
	creatorType: CredentialWorkActorTypeSchema.or(z.literal("system")),
	creatorId: z.string().trim().min(1).max(300),
	creatorSessionId: z
		.string()
		.max(300)
		.nullable()
		.describe(
			"External-agent session fence, or harness requester provenance on an owner-authenticated call. Provenance grants no execution authority.",
		),
	state: WorkInteractionStateSchema,
	requestedAt: z.iso.datetime(),
	dueAt: z.iso
		.datetime()
		.nullable()
		.describe(
			"Actual source deadline, or null. Owner triage and preferred review targets are not deadlines.",
		),
	expiresAt: z.iso
		.datetime()
		.nullable()
		.describe("Nullable when the request has no automatic expiry deadline."),
	resolvedAt: z.iso
		.datetime()
		.nullable()
		.describe(
			"Null until a response resolves or a cancellation closes the request.",
		),
	version: z.number().int().positive(),
	metadata: metadataSchema,
});

export const DelegateWorkInteractionToStewardResultSchema = z.strictObject({
	request: WorkInteractionRequestSchema,
	steward: z.strictObject({ id: z.uuid(), name: z.string() }),
	woken: z
		.boolean()
		.describe(
			"The steward tedi acknowledged the wake; when false it still finds the ask in its inbox.",
		),
});

export const WorkInteractionResponseSchema = z.strictObject({
	id: z.uuid(),
	requestId: WorkInteractionRequestIdSchema,
	responseKind: WorkInteractionResponseKindSchema,
	body: z.string().trim().min(1).max(20_000),
	artifactRef: z
		.string()
		.trim()
		.min(1)
		.max(2_000)
		.nullable()
		.describe(
			"Nullable when the response is self-contained and has no linked artifact.",
		),
	artifactVersion: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.nullable()
		.describe(
			"Nullable with artifactRef; otherwise pins the referenced artifact version.",
		),
	artifactDigest: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.nullable()
		.describe("Optional integrity digest for the referenced artifact version."),
	resolvesRequest: z.boolean(),
	respondedByType: CredentialWorkActorTypeSchema,
	respondedById: z.string().trim().min(1).max(300),
	respondedBySessionId: z
		.string()
		.max(300)
		.nullable()
		.describe(
			"Present only when the responder is an external agent with an immutable session.",
		),
	respondedAt: z.iso.datetime(),
	metadata: metadataSchema,
});

export const CreateWorkInteractionInputSchema = z
	.strictObject({
		workItemId: z
			.uuid()
			.optional()
			.describe(
				"Supply for Work Item context; exactly one context identifier is required.",
			),
		caseId: z
			.uuid()
			.optional()
			.describe(
				"Supply for epic (Work case) context; exactly one context identifier is required.",
			),
		projectId: z
			.uuid()
			.optional()
			.describe(
				"Supply for project context; exactly one context identifier is required.",
			),
		kind: WorkInteractionKindSchema,
		subject: WorkInteractionRequestSchema.shape.subject.describe(
			"For a person: one plain question they can answer, such as 'Grant read access to the logs database?'. Never instructions about the card or data only an agent can gather.",
		),
		prompt: WorkInteractionRequestSchema.shape.prompt.describe(
			"Background and agent instructions. For a person it appears under 'Details for agents'; put the choices in metadata.decisionCard.options (2-3 concrete options).",
		),
		reviewAfterDays: z
			.number()
			.int()
			.min(1)
			.max(30)
			.default(3)
			.describe(
				"After this many unanswered days, the asking tedi or agent rechecks the source and closes with a note or re-asks once.",
			),
		notificationReason: z
			.enum(["update", "failure", "blocked_approval"])
			.optional()
			.describe(
				"Routine machine status updates to a person batch into a digest. Failures, blocked approvals and deadlines under 24 hours interrupt immediately.",
			),
		reason: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Why this needs the person, in one plain line. Required for a question or input addressed to a user; stored as metadata.reason. Never ask a person to do agent housekeeping (closing or cancelling scratch Work): finish it or file it on your own Work.",
			),
		requestedFrom: z
			.strictObject({
				type: WorkInteractionTargetTypeSchema,
				id: z.string().trim().min(1).max(300),
			})
			.describe("Concrete principal requested to respond."),
		dueAt: z.iso
			.datetime()
			.optional()
			.describe(
				"Optional actual deadline from the source. Never default to an owner triage or review target. Omit when the source has no deadline.",
			),
		expiresAt: z.iso
			.datetime()
			.optional()
			.describe(
				"Optional hard expiry after which the open request is no longer actionable.",
			),
		metadata: metadataSchema.default({}),
	})
	.superRefine((value, context) => {
		const contextCount = [
			value.workItemId,
			value.caseId,
			value.projectId,
		].filter((candidate) => candidate !== undefined).length;
		if (contextCount !== 1) {
			context.addIssue({
				code: "custom",
				message: "Exactly one of workItemId, caseId, or projectId is required",
				path: ["workItemId"],
			});
		}
		// A captured agent turn is triaged into its one-line need server-side.
		if (
			(value.kind === "question" || value.kind === "input") &&
			value.requestedFrom.type === "user" &&
			value.reason === undefined &&
			value.metadata.schema !== DECISION_CAPTURE_SCHEMA
		) {
			context.addIssue({
				code: "custom",
				message:
					"Say in one plain line why this needs the person (reason). Agent housekeeping never goes to a person.",
				path: ["reason"],
			});
		}
		// What a person reads must be a question they can answer, not agent copy.
		if (
			(value.kind === "question" || value.kind === "input") &&
			value.requestedFrom.type === "user" &&
			value.metadata.schema !== DECISION_CAPTURE_SCHEMA
		) {
			for (const field of ["subject", "reason", "prompt"] as const) {
				const issue = agentAddressedIssue(value[field] ?? "");
				// The prompt is the agents' detail: only card mechanics are wrong there.
				if (!issue || (field === "prompt" && issue !== "card_mechanics"))
					continue;
				context.addIssue({
					code: "custom",
					message: AGENT_ADDRESSED_MESSAGES[issue],
					path: [field],
				});
			}
		}
	});

export const RespondToWorkInteractionInputSchema = z
	.strictObject({
		requestId: WorkInteractionRequestIdSchema,
		responseId: z
			.uuid()
			.optional()
			.describe(
				"Reuse this ID with the same plain coordination update when retrying the organization-store pilot. Other response families do not support this key.",
			),
		expectedRequestVersion: z.number().int().positive(),
		responseKind: WorkInteractionResponseKindSchema,
		body: WorkInteractionResponseSchema.shape.body,
		artifactRef: z
			.string()
			.trim()
			.min(1)
			.max(2_000)
			.optional()
			.describe(
				"Optional artifact reference; requires artifactVersion when supplied.",
			),
		artifactVersion: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Optional artifact version; requires artifactRef when supplied.",
			),
		artifactDigest: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Optional integrity digest; valid only with an artifact reference and version.",
			),
		resolvesRequest: z.boolean().default(true),
		reviewedChangesThrough: z.iso
			.datetime()
			.optional()
			.describe(
				"Set after a stale-card refusal that returned reviewedChangesThrough: the person read the newer Work note and answers against it. Newer changes still block the answer.",
			),
		metadata: metadataSchema
			.default({})
			.describe(
				'Bounded response metadata. An answer that started from the request\'s latestDraft cites it as {draftId, draftOutcome: accepted|edited|replaced, editRatio: 0..1}; draft acceptance is measured from these keys. `delivery: "none"` marks a closure (a status update acknowledged, not a question answered) that must not be delivered to the asking session or handed off: it never appears in list_undelivered_work_interaction_responses and is ledgered as not needed.',
			),
	})
	.superRefine((value, context) => {
		if (containsCardSecret([value.body, value.metadata]))
			context.addIssue({
				code: "custom",
				message: CARD_SECRET_MESSAGE,
				path: ["body"],
			});
		if (
			(value.artifactRef === undefined) !==
			(value.artifactVersion === undefined)
		) {
			context.addIssue({
				code: "custom",
				message: "artifactRef and artifactVersion must be supplied together",
				path: ["artifactRef"],
			});
		}
		if (value.artifactDigest !== undefined && value.artifactRef === undefined) {
			context.addIssue({
				code: "custom",
				message: "artifactDigest requires artifactRef and artifactVersion",
				path: ["artifactDigest"],
			});
		}
	});

export const CancelWorkInteractionInputSchema = z.strictObject({
	requestId: z.uuid(),
	expectedRequestVersion: z.number().int().positive(),
});

export const DismissCommitmentRemindersInputSchema = z.strictObject({
	requestIds: z.array(z.uuid()).min(1).max(200),
});

export const DismissCommitmentRemindersResultSchema = z.strictObject({
	dismissed: z.array(z.uuid()),
});

export const ReviewWorkInteractionInputSchema = z.strictObject({
	requestId: z.uuid(),
	expectedRequestVersion: z.number().int().positive(),
	action: z.enum(["close", "reask", "continued"]),
	note: z.string().trim().min(1).max(2_000),
	responseId: z.uuid().optional(),
	evidenceId: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.optional()
		.describe(
			"For continued: an owner tool.completed event after the exact answer, or an owner-session succeeded Work Attempt after it. This proves continuation, not a provider effect.",
		),
});

export const GetWorkInteractionInputSchema = z.strictObject({
	requestId: WorkInteractionRequestIdSchema,
	responseCursor: WorkInteractionCursorSchema.optional().describe(
		"Opaque response-ledger cursor; omit to start with the newest bounded page.",
	),
	responseLimit: z.number().int().min(1).max(100).default(50),
});

/**
 * A tedi-drafted reply proposal for an open, non-urgent decision-capture
 * question. A draft never answers the question: the target user answers
 * through `respond_to_work_interaction` and, when the answer started from a
 * draft, cites it in response metadata as {@link WorkInteractionDraftAnswerMetadataSchema}.
 */
export const WorkInteractionReplyDraftSchema = z.strictObject({
	id: z.uuid(),
	body: z.string().min(1).max(6_000),
	rationale: z
		.string()
		.min(1)
		.max(2_000)
		.describe("Why the drafting tedi proposed this reply"),
	drafterId: z.string().describe("The drafting tedi's id"),
	drafterName: z
		.string()
		.nullable()
		.describe(
			"The drafting tedi's display name; null when it cannot be resolved",
		),
	createdAt: z.string(),
	turnType: z
		.string()
		.nullable()
		.describe("The drafter's turn-type label; acceptance is measured per type"),
	delivery: z
		.enum(["review", "auto"])
		.describe(
			"`review`: waits for the user to accept, edit, or replace it; `auto`: the server judged it safe to send without review",
		),
	gate: AgentReplyDeliveryGateResultSchema.nullable()
		.optional()
		.describe(
			"Audit of the Clef delivery gate behind `delivery`; null when the gate was not reached",
		),
});
export type WorkInteractionReplyDraft = z.infer<
	typeof WorkInteractionReplyDraftSchema
>;

/**
 * Answer metadata convention for a response that started from a reply draft.
 * Clients write these keys into `respond_to_work_interaction.metadata`; draft
 * acceptance (`get_agent_reply_draft_acceptance`) is measured from them.
 */
export const WorkInteractionDraftAnswerMetadataSchema = z.object({
	draftId: z.uuid().describe("The `latestDraft.id` the answer started from"),
	draftOutcome: z
		.enum(["accepted", "edited", "replaced"])
		.describe(
			"`accepted`: sent unchanged; `edited`: sent after edits; `replaced`: the draft was discarded and the user wrote their own answer",
		),
	editRatio: z
		.number()
		.min(0)
		.max(1)
		.describe(
			"Normalized edit distance between draft and sent body: 0 unchanged, 1 fully rewritten",
		),
});
export type WorkInteractionDraftAnswerMetadata = z.infer<
	typeof WorkInteractionDraftAnswerMetadataSchema
>;

export const GetWorkInteractionResultSchema = z.strictObject({
	request: WorkInteractionRequestSchema,
	effectiveState: WorkInteractionStateSchema,
	canRespond: z.boolean(),
	canCancel: z.boolean(),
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
	responses: z.strictObject({
		data: z.array(WorkInteractionResponseSchema),
		nextCursor: WorkInteractionCursorSchema.nullable().describe(
			"Null when the interaction has no further response page.",
		),
		hasMore: z.boolean(),
	}),
});

export const WorkInteractionInboxRowSchema = z.strictObject({
	request: WorkInteractionRequestSchema,
	effectiveState: WorkInteractionStateSchema,
	canRespond: z.boolean(),
	canCancel: z.boolean(),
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
					workItem: WorkInteractionInboxRowSchema.shape.workItem
						.unwrap()
						.extend({ title: z.string().max(500) })
						.nullable(),
				}),
			)
			.max(5),
	});

/** How an answer reached the session that asked. */
export const WorkInteractionDeliveryViaSchema = z.enum([
	"hook",
	"supervisor_resume",
	"codex_queue",
	"codex_resume",
	"prompt_context",
	"handoff",
]);

/**
 * Where a session question's answer stands, shown as `metadata.delivery` on
 * the request: saved (not yet in the session), delivered, acknowledged (the
 * session ran a turn on it), handed off to the user's lead session, or not
 * needed (the answer was a closure sent with `metadata.delivery: "none"`).
 */
export const WorkInteractionDeliveryOverlaySchema = z.object({
	state: z.enum([
		"saved",
		"delivered",
		"acknowledged",
		"handed_off",
		"not_needed",
	]),
	via: WorkInteractionDeliveryViaSchema.or(z.literal("none")).nullable(),
	deliveredAt: z.string().nullable(),
	acknowledgedAt: z.string().nullable(),
	handoffTo: z.string().nullable(),
});

export const AckWorkInteractionDeliveryInputSchema = z.strictObject({
	responseIds: z
		.array(z.uuid())
		.min(1)
		.max(50)
		.describe("Answers (response ids) that reached the asking session."),
	via: WorkInteractionDeliveryViaSchema,
	acknowledged: z
		.boolean()
		.default(false)
		.describe(
			"True once the session ran a turn on the answer, not only received it.",
		),
	handoffTo: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.optional()
		.describe("With via=handoff: who took it over, in plain words."),
	handoffRef: z
		.uuid()
		.optional()
		.describe("With via=handoff: the Work Item that carries it."),
});

export const AckWorkInteractionDeliveryResultSchema = z.strictObject({
	data: z.array(
		z.strictObject({
			responseId: z.uuid(),
			requestId: z.uuid(),
			deliveredAt: z.string().nullable(),
			via: z.string().nullable(),
			acknowledgedAt: z.string().nullable(),
		}),
	),
});

export const RecordReplyDraftDeliveryInputSchema = z.strictObject({
	requestId: z.uuid(),
	draftId: z
		.uuid()
		.describe("The `auto` reply draft that reached the asking session."),
	via: WorkInteractionDeliveryViaSchema.exclude(["handoff"]),
});

export const RecordReplyDraftDeliveryResultSchema = z.strictObject({
	request: WorkInteractionRequestSchema,
	response: WorkInteractionResponseSchema.describe(
		"The tedi's answer the draft became (metadata {draftId, draftOutcome: auto}).",
	),
	deliveredAt: z.string().nullable(),
	via: z.string().nullable(),
	/** False when an earlier call had already recorded this draft. */
	created: z.boolean(),
});

export const ListUndeliveredWorkInteractionResponsesInputSchema =
	z.strictObject({
		requestId: z.uuid().optional().describe("Only answers to this request."),
		sessionId: z
			.string()
			.trim()
			.min(1)
			.max(100)
			.optional()
			.describe("Only answers to this agent session's questions."),
		host: z.string().trim().min(1).max(50).optional(),
		respondedAfter: z.iso
			.datetime()
			.optional()
			.describe("Only answers given at or after this instant (default 24h)."),
		limit: z.number().int().min(1).max(100).default(50),
	});

export const ListUndeliveredWorkInteractionResponsesResultSchema =
	z.strictObject({
		data: z.array(
			z.strictObject({
				responseId: z.uuid(),
				requestId: z.uuid(),
				subject: z.string(),
				body: z.string(),
				respondedAt: z.string(),
				sessionId: z.string(),
				host: z.string().nullable(),
				workItemId: z.uuid().nullable(),
				projectId: z.uuid().nullable(),
			}),
		),
		observedAt: z.iso.datetime(),
	});

export const RefreshDecisionSourcesInputSchema = z.strictObject({
	projectId: z.uuid().optional(),
});
export const RefreshDecisionSourcesResultSchema = z.strictObject({
	created: z.number().int().nonnegative(),
	superseded: z.number().int().nonnegative().default(0),
	scanned: z.number().int().nonnegative(),
	hasMore: z.boolean(),
});
