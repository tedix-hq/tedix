/**
 * Run log and steering for a Work Item Attempt: the steps a run reports while
 * it works, and the follow-ups or stop a person or tedi sends to it.
 */

import * as z from "zod";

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
	choices: z
		.array(z.string().trim().min(1).max(100))
		.min(2)
		.max(5)
		.optional()
		.describe(
			"Only on a question step: the short answers the agent offers. The person may also answer in their own words.",
		),
});
export type WorkAttemptStep = z.infer<typeof WorkAttemptStepSchema>;

export const WorkAttemptMessageKindSchema = z.enum(["follow_up", "stop"]);
export type WorkAttemptMessageKind = z.infer<
	typeof WorkAttemptMessageKindSchema
>;

export const WorkAttemptMessageSenderTypeSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
]);

/** A message as the runner receives it with its step report. */
export const WorkAttemptPendingMessageSchema = z.object({
	id: z.uuid(),
	kind: WorkAttemptMessageKindSchema,
	body: z.string().max(4_000),
	senderType: WorkAttemptMessageSenderTypeSchema,
	senderId: z.string().min(1).max(300),
	interrupt: z
		.boolean()
		.describe(
			"True for a follow-up that should stop the agent's current turn instead of waiting for it to end.",
		),
	createdAt: z.iso.datetime(),
});
export type WorkAttemptPendingMessage = z.infer<
	typeof WorkAttemptPendingMessageSchema
>;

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
		.array(z.uuid())
		.max(50)
		.optional()
		.describe("Messages the runner has acted on since its last report."),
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
});

export const WorkAttemptReplayModeSchema = z.enum(["incremental", "snapshot"]);
export type WorkAttemptReplayMode = z.infer<typeof WorkAttemptReplayModeSchema>;

export const ListWorkAttemptStepsInputSchema = z.strictObject({
	id: z.uuid(),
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
		.max(4_000)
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

export const StopWorkAttemptInputSchema = z.strictObject({ id: z.uuid() });

export const NATIVE_PROVIDER_APPROVAL_CLASS_ID = "native-provider-approval";

export const NativeProviderApprovalProviderSchema = z.enum([
	"codex",
	"claude-code",
	"opencode",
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
