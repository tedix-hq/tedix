/**
 * Run log and steering for a Work Item Attempt: the steps a run reports while
 * it works, and the follow-ups or stop a person or tedi sends to it.
 */

import * as z from "zod";
import { WorkAttemptOutcomeSchema } from "./work-attempts";
import { WorkInteractionRequestIdSchema } from "./work-interactions";
import { WorkItemIdOrPrefixSchema } from "./work-item-id";
import { WorkUsageHoldSchema } from "../utils/work-usage-hold";

/**
 * The one machine scope that reads a run's steps and steers the run and nothing
 * else. The tedi runtime delegates it over its trusted service binding for the
 * calling tedi, so its agent-run tools work without the wider `mcp:work.read`
 * and `mcp:work.write`. A follow-up or a stop still needs the Work Item's
 * owner or steward.
 */
export const WORK_RUN_STEER_SCOPE = "work:steer";

export const WorkAttemptStepKindSchema = z.enum([
	"started",
	"message",
	"command",
	"tool",
	"file_change",
	"error",
	"follow_up",
	"question",
	"stopped",
	"finished",
]);
export type WorkAttemptStepKind = z.infer<typeof WorkAttemptStepKindSchema>;

const QuestionChoicesSchema = z
	.array(z.string().trim().min(1).max(100))
	.min(2)
	.max(5);

export const WorkAttemptStepSchema = z.object({
	seq: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"Position of the step in its run. The runner counts up from its first step; a step whose seq is already stored is ignored.",
		),
	at: z
		.number()
		.int()
		.nonnegative()
		.describe("When the step happened, in milliseconds since 1 January 1970."),
	kind: WorkAttemptStepKindSchema,
	text: z
		.string()
		.max(500)
		.describe("Short summary of the step. Never tool output or file contents."),
	choices: QuestionChoicesSchema.optional().describe(
		"Only on a question step: the short answers the agent offers. The person may also answer in their own words.",
	),
});
export type WorkAttemptStep = z.infer<typeof WorkAttemptStepSchema>;

/** A question a chat agent asks: a run's question step, always with choices. */
export const ChatQuestionSchema = z
	.object({
		text: z.string().trim().min(1).max(500),
		choices: QuestionChoicesSchema,
		/** The choice the agent would pick, word for word. */
		recommended: z.string().trim().optional(),
	})
	.refine(({ choices }) => new Set(choices).size === choices.length, {
		message: "Each choice must be different.",
		path: ["choices"],
	})
	.refine(
		({ choices, recommended }) =>
			recommended === undefined || choices.includes(recommended),
		{
			message: "recommended must be one of the choices, word for word.",
			path: ["recommended"],
		},
	);
export type ChatQuestion = z.infer<typeof ChatQuestionSchema>;

export const WorkAttemptMessageKindSchema = z.enum(["follow_up", "stop"]);

export const WorkAttemptMessageSenderTypeSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
]);

/** Longest run message body a runner receives or a person sends. */
export const WORK_ATTEMPT_MESSAGE_BODY_MAX = 4_000;

/** A message as the runner receives it with its step report. */
export const WorkAttemptPendingMessageSchema = z.object({
	id: WorkInteractionRequestIdSchema.describe(
		"An owner update carries the ID of its Work Interaction, which is not always a UUID.",
	),
	kind: WorkAttemptMessageKindSchema,
	body: z.string().max(WORK_ATTEMPT_MESSAGE_BODY_MAX),
	senderType: WorkAttemptMessageSenderTypeSchema,
	senderId: z.string().min(1).max(300),
	interrupt: z
		.boolean()
		.describe(
			"True for a follow-up that should stop the agent's current turn instead of waiting for it to end.",
		),
	createdAt: z.iso.datetime(),
});

export const WorkAttemptMessageSchema = WorkAttemptPendingMessageSchema.extend({
	deliveredAt: z.iso
		.datetime()
		.nullable()
		.describe("When the runner received the message; null while it waits."),
	appliedAt: z.iso
		.datetime()
		.nullable()
		.describe("When the runner acted on the message; null until then."),
});
export type WorkAttemptMessage = z.infer<typeof WorkAttemptMessageSchema>;

export const AppendWorkAttemptStepsInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z.uuid(),
	steps: z
		.array(WorkAttemptStepSchema)
		.max(50)
		.describe(
			"New steps of this run, oldest first. May be empty to only collect waiting messages.",
		),
	appliedMessageIds: z
		.array(WorkInteractionRequestIdSchema)
		.max(50)
		.optional()
		.describe("Messages the runner has acted on since its last report."),
});

/** A bounded live repository inspection the runner is asked to answer. */
export const WorkAttemptInspectionClaimSchema = z.object({
	id: z.uuid(),
	operation: z.enum(["status", "diff", "read"]),
	path: z
		.string()
		.min(1)
		.max(4_096)
		.nullable()
		.describe("Required for per-file diff/read; null for status inventory."),
	expiresAt: z.iso
		.datetime()
		.describe("The runner ignores a claim handed to it after this time."),
});

export const AppendWorkAttemptStepsResultSchema = z.object({
	approvalWait: z
		.object({ id: z.uuid(), expiresAt: z.iso.datetime() })
		.optional(),
	accepted: z
		.number()
		.int()
		.nonnegative()
		.describe("How many of the sent steps were new and stored."),
	pending: z
		.array(WorkAttemptPendingMessageSchema)
		.describe(
			"Messages this run has not yet reported in appliedMessageIds, oldest first. A message is returned again until then, so tell them apart by id.",
		),
	inspections: z
		.array(WorkAttemptInspectionClaimSchema)
		.optional()
		.describe(
			"Bounded live repository inspections waiting for this runner's answer, oldest first. Answer each once through reportAttemptRepositoryInspection.",
		),
});

export const WorkAttemptReplayModeSchema = z.enum(["incremental", "snapshot"]);
export type WorkAttemptReplayMode = z.infer<typeof WorkAttemptReplayModeSchema>;

export const CopySettledWorkAttemptStepsInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z.uuid(),
	afterSeq: z.number().int().nonnegative().optional(),
});

export const CopySettledWorkAttemptStepsResultSchema = z.object({
	verifiedRows: z.number().int().nonnegative(),
	nextAfterSeq: z.number().int().nonnegative().nullable(),
});

export const ListWorkAttemptStepsInputSchema = z.strictObject({
	id: WorkItemIdOrPrefixSchema,
	attemptId: z
		.uuid()
		.optional()
		.describe("Omit to read the newest run of the Work Item."),
	afterSeq: z.coerce
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe("Return only steps after this seq."),
	mode: WorkAttemptReplayModeSchema.optional().describe(
		"Use 'snapshot' to fetch a bounded tail window of the latest steps on reconnect.",
	),
	limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});

export const WorkAttemptRunnerInfoSchema = z.object({
	harness: z.string().max(100).nullable(),
	harnessVersion: z.string().max(100).nullable(),
	model: z.string().max(200).nullable(),
	modelProvider: z.string().max(100).nullable(),
	machine: z.string().max(200).nullable(),
});
export type WorkAttemptRunnerInfo = z.infer<typeof WorkAttemptRunnerInfoSchema>;

export const WorkAttemptRunCapabilitiesSchema = z.object({
	steps: z.enum(["live", "turn_end", "none"]),
	stepsNote: z.string().max(300).nullable().optional(),
	followUp: z.boolean(),
	followUpNote: z.string().max(300).nullable().optional(),
	repositoryFeedback: z.boolean().optional(),
	repositoryInspection: z
		.boolean()
		.optional()
		.describe(
			"True when the runner answers bounded live repository inspections, so the Changes view can read its checkout.",
		),
	interrupt: z.boolean(),
	interruptNote: z.string().max(300).nullable().optional(),
	stop: z.boolean(),
	stopNote: z.string().max(300).nullable().optional(),
});
export type WorkAttemptRunCapabilities = z.infer<
	typeof WorkAttemptRunCapabilitiesSchema
>;

export const ListWorkAttemptStepsResultSchema = z.object({
	attemptId: z
		.uuid()
		.nullable()
		.describe("The run these steps belong to; null when none has started."),
	live: z
		.boolean()
		.describe(
			"True while the run has no outcome and its lease has not expired.",
		),
	usageHold: WorkUsageHoldSchema.optional().describe(
		"Only while no run has started: the usage allowance the task waits for.",
	),
	steps: z.array(WorkAttemptStepSchema),
	messages: z.array(WorkAttemptMessageSchema),
	earliestSeq: z.number().int().nonnegative().nullable().optional(),
	latestSeq: z.number().int().nonnegative().nullable().optional(),
	replayMode: WorkAttemptReplayModeSchema.optional(),
	cursorReset: z
		.boolean()
		.optional()
		.describe(
			"True when afterSeq was invalid for this Attempt and the server returned a bounded snapshot instead.",
		),
	hasMore: z
		.boolean()
		.optional()
		.describe(
			"True when more steps exist beyond this bounded replay or snapshot page.",
		),
	runner: WorkAttemptRunnerInfoSchema.optional(),
	capabilities: WorkAttemptRunCapabilitiesSchema.optional(),
	desktopResult: z
		.object({
			outcome: WorkAttemptOutcomeSchema.nullable(),
			summary: z.string().max(4_000).nullable(),
			screenshots: z.array(z.object({ id: z.uuid(), uri: z.string() })).max(5),
		})
		.optional(),
});
export type ListWorkAttemptStepsResult = z.infer<
	typeof ListWorkAttemptStepsResultSchema
>;

export const SendWorkAttemptMessageInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z
		.uuid()
		.optional()
		.describe("Refuse if this is no longer the newest run."),
	clientRequestId: z
		.uuid()
		.optional()
		.describe(
			"Stable idempotency key for a follow-up to an exact Attempt. Requires attemptId; retrying with the same key and body returns the stored message without duplicating it.",
		),
	repositoryFeedbackRequestId: z
		.uuid()
		.optional()
		.describe(
			"Stable request ID for feedback from live repository review. Requires an exact Attempt and queues without interrupting it.",
		),
	body: z
		.string()
		.trim()
		.min(1)
		.max(WORK_ATTEMPT_MESSAGE_BODY_MAX)
		.describe(
			"The follow-up for the agent. It is applied after the agent's current turn ends, unless interrupt is set.",
		),
	interrupt: z
		.boolean()
		.optional()
		.describe(
			"Set to true to stop the agent's current turn and apply the follow-up right away, on the same session. Work the agent had not finished in that turn is not rolled back. When the turn cannot be stopped cleanly the follow-up is applied after the turn ends.",
		),
});

export const StopWorkAttemptInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z
		.uuid()
		.optional()
		.describe("Refuse if this is no longer the newest run."),
});

const InspectionGitRevisionSchema = z.string().regex(/^[a-f0-9]{40}$/);

/**
 * The bounded observation a lane runner reports for one inspection claim.
 * The server stamps `observedAt` and `nonAtomic` when it stores the report;
 * the full stored row is validated against RepositoryInspectionResultSchema.
 */
export const WorkAttemptRepositoryInspectionReportSchema = z.strictObject({
	baselineSha: InspectionGitRevisionSchema,
	currentSha: InspectionGitRevisionSchema,
	/** Stable identity of the checkout generation this observation is from. */
	generationId: z.string().trim().min(1).max(300),
	kind: z.enum(["git", "file", "symlink"]),
	dataBase64: z.string().max(750_000),
	stderrBase64: z.string().max(750_000),
	exitCode: z.number().int(),
	timedOut: z.boolean(),
	truncated: z.boolean(),
	truncationReasons: z
		.array(
			z.enum([
				"byte_limit",
				"entry_limit",
				"hunk_limit",
				"line_limit",
				"timeout",
			]),
		)
		.max(5),
	files: z
		.array(
			z.object({
				path: z.string().min(1).max(4_096),
				status: z.enum([
					"added",
					"deleted",
					"modified",
					"type_changed",
					"unmerged",
					"untracked",
					"unknown",
				]),
				rawStatus: z.string().min(1).max(8),
				untracked: z.boolean(),
			}),
		)
		.max(200)
		.optional(),
	entryCount: z.number().int().nonnegative().max(200).optional(),
	binary: z.boolean().optional(),
	skipReason: z
		.enum([
			"binary",
			"command_failed",
			"invalid_utf8",
			"unsupported_content_filter",
		])
		.nullable()
		.optional(),
	hunks: z
		.array(
			z.object({
				header: z.string().max(4_096),
				oldStart: z.number().int().nonnegative(),
				oldLines: z.number().int().nonnegative(),
				newStart: z.number().int().nonnegative(),
				newLines: z.number().int().nonnegative(),
				lines: z
					.array(
						z.object({
							kind: z.enum(["addition", "context", "deletion", "meta"]),
							content: z.string().max(16_384),
							oldLine: z.number().int().positive().nullable(),
							newLine: z.number().int().positive().nullable(),
						}),
					)
					.max(2_000),
			}),
		)
		.max(200)
		.optional(),
	size: z.number().int().nonnegative().optional(),
});

/**
 * The runner's answer to one inspection claim. `inspectionId` is the claim id
 * the runner received with its step report; a claim that expired or was
 * already answered is refused.
 */
export const ReportWorkAttemptRepositoryInspectionInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z.uuid(),
	inspectionId: z.uuid(),
	result: WorkAttemptRepositoryInspectionReportSchema,
});

export const NATIVE_PROVIDER_APPROVAL_CLASS_ID = "native-provider-approval";

export const NativeProviderApprovalProviderSchema = z.enum([
	"codex",
	"claude-code",
	"opencode",
	"t3",
]);
export type NativeProviderApprovalProvider = z.infer<
	typeof NativeProviderApprovalProviderSchema
>;

/**
 * Metadata binding a Decisions card to a single live provider approval callback
 * on one exact coding Attempt. Stale or replaced Attempts expire the card.
 */
export const NativeProviderApprovalMetadataSchema = z.strictObject({
	version: z.literal(1),
	provider: NativeProviderApprovalProviderSchema,
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	providerRequestId: z.string().trim().min(1).max(200),
	callbackToken: z.uuid(),
	method: z.string().trim().min(1).max(200),
	summary: z.string().trim().min(1).max(500),
	expiresAt: z.iso.datetime(),
});
export type NativeProviderApprovalMetadata = z.infer<
	typeof NativeProviderApprovalMetadataSchema
>;
