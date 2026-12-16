/**
 * Cognitive Runtime Protocol Schemas
 * Runtime-neutral Tedix shapes for conversations, messages, runs, events,
 * tools, approvals, artifacts, status, and cognitive activity.
 * Enums, adapter inputs, artifact release, and run terminal state live in
 * sibling `cognitive-runtime-*` modules.
 */

import * as z from "zod";
import { BodyExecutionUsageSchema } from "./body-certification";
import { JsonValueSchema } from "./common";
import {
	TediApprovalStatusSchema,
	TediArtifactKindSchema,
	TediCognitiveActivityKindSchema,
	TediConversationStatusSchema,
	TediLivenessVerdictSchema,
	TediMessageRoleSchema,
	TediMessageStatusSchema,
	TediRunStatusSchema,
	TediRuntimeBackendDiagnosticsKindSchema,
	TediRuntimeBackendSchema,
	TediRuntimeEventKindSchema,
	TediRuntimeHealthSchema,
	TediToolCallStatusSchema,
} from "./cognitive-runtime-enums";

// =============================================================================
// SHARED SCHEMAS
// =============================================================================

export const RuntimeMetadataSchema = z.record(z.string(), z.unknown());

export const TediRuntimeRefSchema = z.object({
	backend: TediRuntimeBackendSchema,
	externalId: z.string().optional(),
	externalUrl: z.string().url().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediRuntimeRef = z.infer<typeof TediRuntimeRefSchema>;

export const TediArtifactSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	messageId: z.string().optional(),
	kind: TediArtifactKindSchema,
	name: z.string(),
	mimeType: z.string().nullable().optional(),
	uri: z.string().optional(),
	sizeBytes: z.number().int().nonnegative().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
	accessClassification: z
		.enum(["explicit_shareable", "source_derived", "runtime_private"])
		.nullable()
		.optional()
		.describe(
			"Immutable byte-access classification; runtime_private is never a bearer capability",
		),
	createdAt: z.string(),
});
export type TediArtifact = z.infer<typeof TediArtifactSchema>;

export const TediToolResultSchema = z.object({
	id: z.string(),
	toolCallId: z.string(),
	status: z.enum(["completed", "failed", "canceled"]),
	output: z.unknown().optional(),
	error: z
		.object({
			code: z.string().optional(),
			message: z.string(),
			details: RuntimeMetadataSchema.optional(),
		})
		.optional(),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediToolResult = z.infer<typeof TediToolResultSchema>;

export const TediToolCallSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	messageId: z.string().optional(),
	name: z.string(),
	provider: z.string().nullable().optional(),
	namespace: z.string().nullable().optional(),
	args: z.record(z.string(), z.unknown()).optional(),
	status: TediToolCallStatusSchema,
	result: TediToolResultSchema.optional(),
	approvalRequestId: z.string().nullable().optional(),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediToolCall = z.infer<typeof TediToolCallSchema>;

export const TediApprovalRequestSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	toolCallId: z.string().optional(),
	actionType: z.string(),
	title: z.string(),
	description: z.string().nullable().optional(),
	payload: RuntimeMetadataSchema.optional(),
	status: TediApprovalStatusSchema,
	requestedBy: z.string().nullable().optional(),
	resolvedBy: z.string().nullable().optional(),
	resolution: z.string().nullable().optional(),
	expiresAt: z.string().nullable().optional(),
	createdAt: z.string(),
	resolvedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediApprovalRequest = z.infer<typeof TediApprovalRequestSchema>;

export const TediCognitiveActivitySchema = z.object({
	id: z.string().optional(),
	kind: TediCognitiveActivityKindSchema,
	tediId: z.string().optional(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	title: z.string(),
	summary: z.string().optional(),
	counts: z.record(z.string(), z.number()).optional(),
	refs: z.record(z.string(), z.array(z.string())).optional(),
	details: RuntimeMetadataSchema.optional(),
	createdAt: z.string().optional(),
});
export type TediCognitiveActivity = z.infer<typeof TediCognitiveActivitySchema>;

// =============================================================================
// CORE OBJECT SCHEMAS
// =============================================================================

export const TediConversationSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	organizationId: z.string().optional(),
	title: z.string().nullable().optional(),
	status: TediConversationStatusSchema,
	channel: z.string().nullable().optional(),
	lastMessageAt: z.string().nullable().optional(),
	messageCount: z.number().int().nonnegative().optional(),
	runtime: TediRuntimeRefSchema.optional(),
	createdAt: z.string(),
	updatedAt: z.string().nullable().optional(),
	/** Pin marker — non-null ISO timestamp when pinned. Sourced from the durable
	 *  kernel conversation index (org-shared), not a per-user overlay. */
	pinnedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediConversation = z.infer<typeof TediConversationSchema>;

export const TediMessageAttachmentSchema = z.object({
	content: z.string(),
	durationMs: z.number().positive().optional(),
	fileName: z.string(),
	mimeType: z.string(),
	size: z.number().int().nonnegative().optional(),
	type: z.enum(["audio", "file", "image"]),
});
export type TediMessageAttachment = z.infer<typeof TediMessageAttachmentSchema>;

export const TediMessageSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	conversationId: z.string(),
	runId: z.string().optional(),
	role: TediMessageRoleSchema,
	status: TediMessageStatusSchema,
	content: z.string().default(""),
	contentParts: z.array(z.record(z.string(), JsonValueSchema)).optional(),
	attachments: z.array(TediMessageAttachmentSchema).optional(),
	parentMessageId: z.string().nullable().optional(),
	toolCallIds: z.array(z.string()).optional(),
	artifactIds: z.array(z.string()).optional(),
	runtime: TediRuntimeRefSchema.optional(),
	createdAt: z.string(),
	/**
	 * ISO-8601 timestamp marking when the runtime first began producing this
	 * message. For assistant messages, this is the first `message.delta` event
	 * (or `message.received` for user turns). Optional so existing callers and
	 * historical ledger rows that pre-date timing capture continue to parse.
	 * Paired with `completedAt`, it lets every operator client render elapsed
	 * work consistently across live streams and hydrated history.
	 */
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediMessage = z.infer<typeof TediMessageSchema>;

const ReplayCheckpointFingerprintSchema = z
	.string()
	.regex(/^sha256:[a-f0-9]{64}$/);

const ReplayCheckpointRefSchema = z.object({
	id: z.string().min(1).max(500),
	revision: z
		.string()
		.min(1)
		.max(500)
		.optional()
		.describe(
			"Optional because some canonical resources do not expose version identifiers.",
		),
	fingerprint: ReplayCheckpointFingerprintSchema,
});

/**
 * Immutable references needed to explain and reconstruct compacted context.
 * These are evidence, not authority: replay consumers must revalidate every
 * capability and approval against its canonical owner before acting.
 */
export const TediConversationReplayCheckpointSchema = z.object({
	version: z.literal(1),
	coveredThroughEntryId: z.string().min(1),
	capabilityBindings: z
		.array(
			ReplayCheckpointRefSchema.extend({
				namespace: z.string().min(1).max(300),
			}),
		)
		.max(100),
	artifactRevisions: z.array(ReplayCheckpointRefSchema).max(100),
	pendingApprovals: z
		.array(
			ReplayCheckpointRefSchema.extend({
				status: z.literal("pending"),
			}),
		)
		.max(100),
	workReferences: z
		.array(
			ReplayCheckpointRefSchema.extend({
				kind: z.enum(["work_item", "home_run", "runtime_run"]),
			}),
		)
		.max(100),
	toolResultDependencies: z
		.array(
			ReplayCheckpointRefSchema.extend({
				toolCallId: z.string().min(1).max(500),
			}),
		)
		.max(100),
	contextSources: z
		.array(
			ReplayCheckpointRefSchema.extend({
				kind: z.string().min(1).max(100),
			}),
		)
		.max(200),
	truncated: z.boolean().default(false),
	checkpointDigest: ReplayCheckpointFingerprintSchema,
});
export type TediConversationReplayCheckpoint = z.infer<
	typeof TediConversationReplayCheckpointSchema
>;

/**
 * Latest durable session-compaction marker projected alongside a conversation
 * transcript. The summary describes the history before `firstKeptEntryId`;
 * message rows remain the full canonical ledger transcript.
 */
export const TediConversationCompactionSchema = z.object({
	summary: z.string(),
	firstKeptEntryId: z.string(),
	tokensBefore: z.number().int().nonnegative(),
	createdAt: z.string(),
	checkpoint: TediConversationReplayCheckpointSchema.optional().describe(
		"Absent on historical compactions created before replay checkpoints were recorded.",
	),
});
export type TediConversationCompaction = z.infer<
	typeof TediConversationCompactionSchema
>;

export const TediRunSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	conversationId: z.string(),
	status: TediRunStatusSchema,
	inputMessageId: z.string().optional(),
	outputMessageId: z.string().nullable().optional(),
	activeToolCallId: z.string().nullable().optional(),
	requiredApprovalIds: z.array(z.string()).optional(),
	error: z
		.object({
			code: z.string().optional(),
			message: z.string(),
			details: RuntimeMetadataSchema.optional(),
		})
		.nullable()
		.optional(),
	runtime: TediRuntimeRefSchema.optional(),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	createdAt: z.string(),
	updatedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type TediRun = z.infer<typeof TediRunSchema>;

export const TediRuntimeEventSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	kind: TediRuntimeEventKindSchema,
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	messageId: z.string().optional(),
	toolCallId: z.string().optional(),
	approvalRequestId: z.string().optional(),
	artifactId: z.string().optional(),
	sequence: z.number().int().nonnegative().optional(),
	delta: z.string().optional(),
	payload: RuntimeMetadataSchema.optional(),
	/**
	 * Canonical, body-neutral per-turn token usage — promoted out of the raw
	 * `payload` JSON bag so usage is a typed, queryable field every runtime
	 * backend reports the same way. Optional because not every event kind carries
	 * usage (only the turn-terminal / step events do) and because the underlying
	 * provider may not report counts (the null-absent invariant of
	 * {@link BodyExecutionUsageSchema}). Surfaced from `payload.usage` on read so
	 * no storage migration is required.
	 */
	usage: BodyExecutionUsageSchema.optional(),
	runtime: TediRuntimeRefSchema.optional(),
	createdAt: z.string(),
});
export type TediRuntimeEvent = z.infer<typeof TediRuntimeEventSchema>;

export const TediRuntimeCanonicalStatusSchema = z.object({
	health: TediRuntimeHealthSchema,
	activeConversationId: z.string().nullable().optional(),
	activeRunId: z.string().nullable().optional(),
	activeRunStatus: TediRunStatusSchema.nullable().optional(),
	lastActivityAt: z.string().nullable().optional(),
	lastHeartbeatAt: z.string().nullable().optional(),
	startedAt: z.string().nullable().optional(),
	checkedAt: z.string(),
});
export type TediRuntimeCanonicalStatus = z.infer<
	typeof TediRuntimeCanonicalStatusSchema
>;

export const TediRuntimeBackendDiagnosticsSchema = z.object({
	backend: TediRuntimeBackendSchema,
	kind: TediRuntimeBackendDiagnosticsKindSchema.default("unknown"),
	health: TediRuntimeHealthSchema.optional(),
	state: z.string().nullable().optional(),
	statusDetail: z.string().nullable().optional(),
	connectionId: z.string().nullable().optional(),
	version: z.string().nullable().optional(),
	readiness: RuntimeMetadataSchema.optional(),
	processSummary: RuntimeMetadataSchema.optional(),
	processTracking: RuntimeMetadataSchema.optional(),
	metadata: RuntimeMetadataSchema.optional(),
	raw: z.unknown().optional(),
	checkedAt: z.string().optional(),
	livenessVerdict: TediLivenessVerdictSchema.optional(),
});
export type TediRuntimeBackendDiagnostics = z.infer<
	typeof TediRuntimeBackendDiagnosticsSchema
>;

export const TediRuntimeStatusSchema = z.object({
	tediId: z.string(),
	backend: TediRuntimeBackendSchema,
	health: TediRuntimeHealthSchema,
	canonical: TediRuntimeCanonicalStatusSchema.optional(),
	activeConversationId: z.string().nullable().optional(),
	activeRunId: z.string().nullable().optional(),
	activeRunStatus: TediRunStatusSchema.nullable().optional(),
	lastActivityAt: z.string().nullable().optional(),
	lastHeartbeatAt: z.string().nullable().optional(),
	startedAt: z.string().nullable().optional(),
	version: z.string().nullable().optional(),
	backendDiagnostics: TediRuntimeBackendDiagnosticsSchema.optional(),
	// Adapter diagnostics bag retained until product callers read the explicit
	// `canonical` and `backendDiagnostics` projections directly.
	diagnostics: RuntimeMetadataSchema.optional(),
	checkedAt: z.string(),
	livenessVerdict: TediLivenessVerdictSchema.optional(),
});
export type TediRuntimeStatus = z.infer<typeof TediRuntimeStatusSchema>;
