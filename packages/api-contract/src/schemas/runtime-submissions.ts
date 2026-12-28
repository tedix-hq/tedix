/**
 * Runtime submission + durable stream contract schemas.
 *
 * Tedix-native, body-neutral shapes for the durable submission/attempt lifecycle
 * and the offset-based stream-read envelope. The canonical ledger is Tedix D1.
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";

// =============================================================================
// DURABLE STREAM READ (Phase 3 scaffold)
// =============================================================================

/** Body-neutral runtime-event projection returned by a durable stream read. */
export const RuntimeStreamEventSchema = z.object({
	id: z.string(),
	kind: z.string(),
	conversationId: z.string().nullable().optional(),
	runId: z.string().nullable().optional(),
	messageId: z.string().nullable().optional(),
	causeEventId: z
		.string()
		.min(1)
		.nullable()
		.optional()
		.describe(
			"Absent or null for legacy events and events without an explicitly recorded cause; never inferred during replay.",
		),
	toolCallId: z.string().nullable().optional(),
	approvalRequestId: z.string().nullable().optional(),
	artifactId: z.string().nullable().optional(),
	sequence: z.number().int().nullable().optional(),
	delta: z.string().nullable().optional(),
	payload: z.record(z.string(), JsonValueSchema).nullable().optional(),
	createdAt: z.string(),
});
export type RuntimeStreamEvent = z.infer<typeof RuntimeStreamEventSchema>;

/** Cursor a caller uses to resume a durable run stream from where it left off. */
export const RuntimeStreamReceiptSchema = z.object({
	streamId: z.string(),
	offset: z.number().int().nonnegative(),
	nextOffset: z.number().int().nonnegative(),
	closed: z.boolean(),
	terminalEventId: z.string().nullable().optional(),
	submissionId: z.string().nullable().optional(),
});
export type RuntimeStreamReceipt = z.infer<typeof RuntimeStreamReceiptSchema>;

export const RuntimeStreamReadOutputSchema = z.object({
	events: z.array(RuntimeStreamEventSchema),
	stream: RuntimeStreamReceiptSchema,
});
export type RuntimeStreamReadOutput = z.infer<
	typeof RuntimeStreamReadOutputSchema
>;
