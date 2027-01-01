import * as z from "zod";
import {
	AGENT_ADDRESSED_MESSAGES,
	agentAddressedIssue,
} from "../utils/agent-addressed-text";
import { WORK_INTERACTION_PROMPT_MAX } from "../utils/work-interaction-text";
import { CARD_SECRET_MESSAGE, containsCardSecret } from "../utils/card-secrets";
import { BoundedJsonObjectSchema } from "./bounded-json";
import { CoverageHandoffSchema } from "./coverage-handoff";
import { RecommendationReviewSchema } from "./os-recommendation-review";
import { DECISION_CAPTURE_SCHEMA } from "./work-interaction-decisions";
import { CredentialWorkActorTypeSchema } from "./work-item-fields";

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
		.datetime({ offset: true })
		.describe(
			"Wake time chosen by the addressed person; must be in the future.",
		),
});

// System questions keyed per Work keep their stored composite IDs: a lane
// failure-limit request per Work version, and the retired overdue-review card.
const QuestionIdSchema = z.union([
	z.uuid(),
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

/**
 * Owner-update interactions, and the run messages that carry them, reuse the
 * comment ID. A decision answer's comment ID names the question it answers.
 */
export const WorkInteractionRequestIdSchema = z.union([
	QuestionIdSchema,
	z.templateLiteral([
		"decision-answer:",
		QuestionIdSchema,
		":",
		z.union([z.uuid(), z.literal("not-useful")]),
	]),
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
	// No maximum on reads: a question stored over the limit must still open and
	// be answered. Creation and list rows apply WORK_INTERACTION_PROMPT_MAX.
	prompt: z.string().trim().min(1),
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

export const WORK_QUESTION_RECIPIENT_LIMIT = 10;

export const WorkQuestionGroupInputSchema = z.strictObject({
	id: z.uuid().describe("Reuse this ID to retry the same question."),
	additionalUserIds: z
		.array(z.string().trim().min(1).max(300))
		.min(1)
		.max(WORK_QUESTION_RECIPIENT_LIMIT - 1),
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
		prompt: WorkInteractionRequestSchema.shape.prompt
			.max(WORK_INTERACTION_PROMPT_MAX)
			.describe(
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
		questionGroup: WorkQuestionGroupInputSchema.optional().describe(
			"Ask several named people one plain question about a Work Item. Set requestedFrom to the first person and list the other user IDs here. Each person answers separately. The result is the first request; read it to track replies. Does not support card effects or custom metadata.",
		),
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
		metadata: metadataSchema
			.describe(
				`${metadataSchema.description} For a recommendation review, send a question to one named user with only metadata.recommendationWorkspaceId and two decisionSources of kind output, in recommendation document then comparison sheet order. Pin their current saved revisions from that workspace. In Decisions, the named user records Yes or No with a reason. For a holiday handoff, set kind to coordination, scope it to a project, address one user, and supply only metadata.coverageHandoff: {id: UUID (reuse on retry), from: YYYY-MM-DD, through: YYYY-MM-DD, items: [{kind: task|schedule|draft|chat, title, path: relative OS path, status: ready|needs_access|needs_decision|needs_access_and_decision}]}. This shares references only.`,
			)
			.default({}),
	})
	.superRefine((value, context) => {
		if (
			value.metadata.recommendationWorkspaceId !== undefined &&
			(!RecommendationReviewSchema.safeParse(value.metadata).success ||
				value.kind !== "question" ||
				value.requestedFrom.type !== "user" ||
				Object.keys(value.metadata).length !== 2)
		)
			context.addIssue({
				code: "custom",
				message:
					"A recommendation review needs one person and two distinct saved files from the same workspace.",
				path: ["metadata", "recommendationWorkspaceId"],
			});
		if (value.metadata.coverageHandoff !== undefined) {
			const packet = CoverageHandoffSchema.safeParse(
				value.metadata.coverageHandoff,
			);
			if (
				!packet.success ||
				value.kind !== "coordination" ||
				value.requestedFrom.type !== "user" ||
				!value.projectId ||
				value.questionGroup ||
				value.expiresAt ||
				value.dueAt ||
				Object.keys(value.metadata).length !== 1
			)
				context.addIssue({
					code: "custom",
					message:
						"A holiday handoff needs valid dates and links, one teammate, and a project. It cannot carry decision or access effects.",
					path: ["metadata", "coverageHandoff"],
				});
		}
		if (value.questionGroup) {
			const recipients = [
				value.requestedFrom.id,
				...value.questionGroup.additionalUserIds,
			];
			if (
				!value.workItemId ||
				value.requestedFrom.type !== "user" ||
				value.kind !== "question" ||
				Object.keys(value.metadata).length ||
				new Set(recipients).size !== recipients.length
			) {
				context.addIssue({
					code: "custom",
					message:
						"A shared question needs a task, distinct people, and no custom metadata.",
					path: ["questionGroup"],
				});
			}
		}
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
				"Reuse this ID when retrying the same plain coordination update, so the retry is not saved twice. Other response families do not support this key.",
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
