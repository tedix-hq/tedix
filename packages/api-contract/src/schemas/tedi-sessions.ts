/**
 * Tedi chat session state, message delivery and session deletion.
 */

import * as z from "zod";

export const TediSessionKeySchema = z
	.string()
	.min(1)
	.max(512)
	.regex(/^[a-zA-Z0-9:._-]+$/);
export type TediSessionKey = z.infer<typeof TediSessionKeySchema>;

export const TediSessionStateSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string(),
	userId: z.string(),
	sessionKey: TediSessionKeySchema,
	title: z.string().nullable(),
	pinnedAt: z.string().nullable(),
	deletedAt: z.string().nullable(),
	lastSeenAt: z.number().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export type TediSessionState = z.infer<typeof TediSessionStateSchema>;

export const TediSessionStatePatchSchema = z.object({
	title: z.string().trim().min(1).max(80).nullable().optional(),
	derivedTitle: z.string().trim().min(1).max(80).optional(),
	pinned: z.boolean().optional(),
	deleted: z.boolean().optional(),
	lastSeenAt: z.number().int().nonnegative().optional(),
});
export type TediSessionStatePatch = z.infer<typeof TediSessionStatePatchSchema>;

export const TediSessionStateListSchema = z.object({
	states: z.array(TediSessionStateSchema),
});
export type TediSessionStateList = z.infer<typeof TediSessionStateListSchema>;

/**
 * `sendMessage` receipt. The runtime drives every inject through the durable
 * chat-turn workflow, so a first delivery usually comes back `pending` with no
 * assistant yet; only a redelivered, settled turn carries the reply inline.
 */
export const TediSendMessageResponseSchema = z.object({
	success: z.boolean(),
	error: z.string().optional(),
	runId: z
		.string()
		.optional()
		.describe("Absent when the runtime rejects before creating a run."),
	sessionKey: z
		.string()
		.optional()
		.describe("Absent when the runtime does not resolve a session."),
	pending: z
		.boolean()
		.optional()
		.describe(
			"True when the turn was accepted but has not settled yet; read the reply with read_messages on conversationId.",
		),
	conversationId: z
		.string()
		.optional()
		.describe(
			"The tedi conversation this turn landed in. read_messages with this id returns the reply once the run settles; list_cognitive_runtime_events with runId shows its progress.",
		),
	assistant: z
		.object({
			role: z.literal("assistant"),
			content: z.string(),
			ts: z.number(),
		})
		.optional()
		.describe(
			"Present only when the turn had already settled; absent for pending, async or failed injects.",
		),
});
export type TediSendMessageResponse = z.infer<
	typeof TediSendMessageResponseSchema
>;

export const TediSessionDeleteResponseSchema = z.object({
	success: z.boolean(),
	sessionKey: TediSessionKeySchema,
	runtimeDeleted: z.boolean().optional(),
	retainedTranscripts: z.array(z.string()).optional(),
});
export type TediSessionDeleteResponse = z.infer<
	typeof TediSessionDeleteResponseSchema
>;

/**
 * Bulk session delete (`deleteSessions`). `matched` is the resolved target set
 * (after the explicit-list / pattern / age filter AND the hard
 * `agent:main:main` guard); `deleted` is how many were actually soft-deleted
 * (0 when `dryRun`).
 */
export const TediSessionsBulkDeleteResponseSchema = z.object({
	matched: z.array(z.string()),
	deleted: z.number().int(),
	dryRun: z.boolean(),
});
export type TediSessionsBulkDeleteResponse = z.infer<
	typeof TediSessionsBulkDeleteResponseSchema
>;
