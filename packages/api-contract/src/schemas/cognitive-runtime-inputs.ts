/** Cognitive Runtime adapter input schemas, event cursor, stability, and adapter interface. */

import * as z from "zod";
import {
	TediApprovalStatusSchema,
	TediArtifactKindSchema,
	TediRuntimeBackendSchema,
	TediRuntimeEventKindSchema,
} from "./cognitive-runtime-enums";
import {
	RuntimeMetadataSchema,
	type TediConversation,
	TediConversationCompactionSchema,
	type TediMessage,
	TediMessageAttachmentSchema,
	TediMessageSchema,
	type TediRuntimeEvent,
	TediRuntimeEventSchema,
	type TediRuntimeStatus,
} from "./cognitive-runtime";

// =============================================================================
// ADAPTER INPUT SCHEMAS
// =============================================================================

export const ConversationListCursorSchema = z.string().refine((value) => {
	const separatorAt = value.indexOf("|");
	return separatorAt > 0 && separatorAt < value.length - 1;
}, "Invalid conversation cursor");

export const ReadMessagesInputSchema = z.object({
	tediId: z.string(),
	conversationId: z.string(),
	limit: z.number().int().positive().max(500).optional(),
	cursor: z.string().optional(),
});
export type ReadMessagesInput = z.infer<typeof ReadMessagesInputSchema>;

export const ReadMessagesOutputSchema = z.object({
	messages: z.array(TediMessageSchema),
	compaction: TediConversationCompactionSchema.nullable().describe(
		"Latest valid durable compaction overlay for this conversation, or null before any compaction has been recorded.",
	),
	nextCursor: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Pagination cursor for an older transcript page; absent or null when no older page remains.",
		),
});
export type ReadMessagesOutput = z.infer<typeof ReadMessagesOutputSchema>;

export const EnqueueMessageInputSchema = z.object({
	tediId: z.string(),
	conversationId: z.string().optional(),
	// Empty content is valid for attachment-only sends (voice notes record ""
	// typed text); "content OR attachments" is enforced in the router handler.
	content: z.string(),
	idempotencyKey: z.string().min(1),
	deliver: z.boolean().optional(),
	attachments: z.array(TediMessageAttachmentSchema).optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
	sessionId: z.string().optional(),
});
export type EnqueueMessageInput = z.infer<typeof EnqueueMessageInputSchema>;

export const WriteDispatchIdempotencyInputSchema = z.object({
	idempotencyKey: z.string().min(1),
	tediId: z.string().min(1),
	organizationId: z.string().nullable().optional(),
	conversationId: z.string().min(1),
	status: z.enum(["queued", "failed"]).optional(),
});
export type WriteDispatchIdempotencyInput = z.infer<
	typeof WriteDispatchIdempotencyInputSchema
>;

export const PatchDispatchIdempotencyInputSchema = z.object({
	tediId: z.string().min(1),
	conversationId: z.string().min(1),
	runId: z.string().min(1),
	organizationId: z.string().nullable().optional(),
});
export type PatchDispatchIdempotencyInput = z.infer<
	typeof PatchDispatchIdempotencyInputSchema
>;

export const EnqueueMessageOutputSchema = z.object({
	idempotencyKey: z.string(),
	conversationId: z.string(),
	runId: z.string().optional(),
	status: z.enum(["queued", "failed"]),
	error: z.string().optional(),
	/** Machine-readable failure reason when status=failed. Mirrors RunTerminalReason
	 * for the subset of reasons reachable on the enqueue path. */
	reason: z.enum(["dispatch_failed", "runtime_unavailable"]).optional(),
});
export type EnqueueMessageOutput = z.infer<typeof EnqueueMessageOutputSchema>;

export const StreamEventsInputSchema = z.object({
	tediId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	cursor: z.string().optional(),
});
export type StreamEventsInput = z.infer<typeof StreamEventsInputSchema>;

export const ListApprovalsInputSchema = z.strictObject({
	tediId: z.string(),
	status: TediApprovalStatusSchema.optional(),
	limit: z.number().int().positive().max(500).optional(),
	cursor: z.string().optional(),
});
export type ListApprovalsInput = z.infer<typeof ListApprovalsInputSchema>;

export const StopRunInputSchema = z.object({
	tediId: z.string(),
	runId: z.string(),
	conversationId: z.string().optional(),
	reason: z.string().optional(),
});
export type StopRunInput = z.infer<typeof StopRunInputSchema>;

export type RuntimeEventCursor = { createdAt: string; id: string };

function runtimeEventCursorBytes(value: string): string {
	return String.fromCharCode(...new TextEncoder().encode(value));
}

export function encodeRuntimeEventCursor(cursor: RuntimeEventCursor): string {
	return btoa(
		runtimeEventCursorBytes(JSON.stringify([cursor.createdAt, cursor.id])),
	)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");
}

export function decodeRuntimeEventCursor(
	value: string,
): RuntimeEventCursor | null {
	try {
		if (value.length > 4_096 || !/^[A-Za-z0-9_-]+$/u.test(value)) return null;
		const padded = value.replaceAll("-", "+").replaceAll("_", "/");
		const json = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: false,
		}).decode(
			Uint8Array.from(
				atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")),
				(character) => character.charCodeAt(0),
			),
		);
		const parsed: unknown = JSON.parse(json);
		if (
			!Array.isArray(parsed) ||
			parsed.length !== 2 ||
			typeof parsed[0] !== "string" ||
			// Older rows can retain the database's UTC CURRENT_TIMESTAMP text.
			!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z| \d{2}:\d{2}:\d{2})$/u.test(
				parsed[0],
			) ||
			!Number.isFinite(
				Date.parse(
					parsed[0].includes(" ")
						? `${parsed[0].replace(" ", "T")}Z`
						: parsed[0],
				),
			) ||
			typeof parsed[1] !== "string" ||
			parsed[1].length === 0
		) {
			return null;
		}
		const cursor = { createdAt: parsed[0], id: parsed[1] };
		return encodeRuntimeEventCursor(cursor) === value ? cursor : null;
	} catch {
		return null;
	}
}

export const RuntimeEventCursorSchema = z
	.string()
	.min(1)
	.max(4_096)
	.refine((value) => decodeRuntimeEventCursor(value) !== null, {
		message: "Invalid runtime event cursor",
	});

export const ListConversationsInputSchema = z.strictObject({
	tediId: z.string(),
	limit: z.number().int().positive().max(500).optional(),
	cursor: RuntimeEventCursorSchema.optional(),
	search: z.string().optional(),
	channel: z.string().optional(),
	includeArchived: z.boolean().optional(),
});
export type ListConversationsInput = z.infer<
	typeof ListConversationsInputSchema
>;

export const ApproveInputSchema = z.object({
	tediId: z.string(),
	approvalRequestId: z.string(),
	approved: z.boolean(),
	resolution: z.string().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type ApproveInput = z.infer<typeof ApproveInputSchema>;

export const GetRuntimeStatusInputSchema = z.object({
	tediId: z.string(),
});
export type GetRuntimeStatusInput = z.infer<typeof GetRuntimeStatusInputSchema>;

export const ListRuntimeEventsInputSchema = z.strictObject({
	tediId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	kind: TediRuntimeEventKindSchema.optional(),
	limit: z.number().int().positive().max(500).optional(),
	/**
	 * Pagination cursor for DESC-paginate-into-older walks. Returns events
	 * before the cursor's `(createdAt, id)` tuple. The field is named `before` (not the
	 * direction-ambiguous `cursor`) so callers cannot accidentally interpret
	 * it as "events newer than X". Pass the `nextBefore` value from the
	 * previous page to fetch the next older page.
	 */
	before: RuntimeEventCursorSchema.optional(),
	/**
	 * Only events created at or after this time. A caller that knows when its
	 * run began passes it so sealed log partitions ending earlier are skipped.
	 */
	since: z.iso.datetime().optional(),
	/**
	 * Compact projection for agent context budgets: drops the `payload` JSON bag
	 * and truncates `delta` to a short preview while keeping ids, kinds, usage,
	 * and timestamps — the bulk a scanning agent rarely needs. Fetch the full event by re-reading without
	 * `summary` once you know WHICH event you care about.
	 */
	summary: z.boolean().optional(),
});
export type ListRuntimeEventsInput = z.infer<
	typeof ListRuntimeEventsInputSchema
>;

export const RecordRuntimeEventInputSchema = TediRuntimeEventSchema.omit({
	id: true,
	createdAt: true,
}).extend({
	id: z.string().optional(),
	createdAt: z.iso.datetime().optional(),
});
export type RecordRuntimeEventInput = z.infer<
	typeof RecordRuntimeEventInputSchema
>;

export const ListArtifactsInputSchema = z.strictObject({
	tediId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string().optional(),
	messageId: z.string().optional(),
	kind: TediArtifactKindSchema.optional(),
	name: z
		.string()
		.optional()
		.describe(
			"Optional exact recorded artifact name filter, e.g. workstation_process/<id>/stdout.log; omission lists every artifact in scope.",
		),
	limit: z.number().int().positive().max(500).optional(),
	cursor: z.string().optional(),
});
export type ListArtifactsInput = z.infer<typeof ListArtifactsInputSchema>;

export const GetRuntimeStabilityInputSchema = z.object({
	tediId: z.string(),
});
export type GetRuntimeStabilityInput = z.infer<
	typeof GetRuntimeStabilityInputSchema
>;

/**
 * Runtime stability diagnostics. Fields are runtime-neutral wrappers around
 * backend-specific health probes.
 * `raw` carries the unfiltered backend payload for adapters that need it; new
 * consumers should read the canonical surface on top.
 */
export const TediRuntimeStabilitySchema = z.object({
	tediId: z.string(),
	backend: TediRuntimeBackendSchema,
	checkedAt: z.string(),
	eventLoop: z
		.object({
			delayMaxMs: z.number().optional(),
			delayP99Ms: z.number().optional(),
			elu: z.number().optional(),
		})
		.passthrough()
		.optional(),
	pluginHooks: z.unknown().optional(),
	startup: z.unknown().optional(),
	tasks: z.unknown().optional(),
	raw: z.unknown().optional(),
});
export type TediRuntimeStability = z.infer<typeof TediRuntimeStabilitySchema>;

export interface TediRuntimeAdapter {
	listConversations(input: ListConversationsInput): Promise<TediConversation[]>;
	readMessages(input: ReadMessagesInput): Promise<TediMessage[]>;
	enqueueMessage?(input: EnqueueMessageInput): Promise<EnqueueMessageOutput>;
	streamEvents(input: StreamEventsInput): AsyncIterable<TediRuntimeEvent>;
	stopRun(input: StopRunInput): Promise<void>;
	approve(input: ApproveInput): Promise<void>;
	getStatus(input: GetRuntimeStatusInput): Promise<TediRuntimeStatus>;
	// Note: listApprovals intentionally lives on the API router, not the adapter.
	// Approvals are Tedix-canonical durable state read from tedi_approval_requests,
	// not adapter-canonical runtime state.
}
