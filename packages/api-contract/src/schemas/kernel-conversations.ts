import * as z from "zod";
import {
	TediMessageAttachmentSchema,
	TediRuntimeRefSchema,
} from "./cognitive-runtime";
import {
	TediMessageRoleSchema,
	TediMessageStatusSchema,
} from "./cognitive-runtime-enums";
import { ConversationListCursorSchema } from "./cognitive-runtime-inputs";

const RuntimeMetadataSchema = z.record(z.string(), z.unknown());

export const ConversationCapabilityReplayNameSchema = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[a-z][a-z0-9_]*$/);

export const ConversationCapabilitySchema = z.strictObject({
	id: z.uuid(),
	conversationId: z.string(),
	capabilityId: z.uuid(),
	replayName: ConversationCapabilityReplayNameSchema,
	name: z.string(),
	slug: z.string(),
	whyPresent: z.strictObject({
		type: z.enum([
			"user",
			"tedi",
			"service",
			"external_agent",
			"api_key",
			"m2m",
			"anonymous",
			"kernel",
		]),
		actorId: z.string(),
		attachedAt: z.string(),
	}),
	authority: z.literal("context_only"),
});
export type ConversationCapability = z.infer<
	typeof ConversationCapabilitySchema
>;

export const ConversationArtifactPinSchema = z.strictObject({
	id: z.uuid(),
	conversationId: z.string(),
	artifactId: z.string().min(1).max(200),
	replayName: ConversationCapabilityReplayNameSchema,
	revision: z.strictObject({
		algorithm: z.literal("sha256"),
		digest: z.string().regex(/^[a-f0-9]{64}$/),
	}),
	artifact: z.strictObject({
		name: z.string(),
		kind: z.string(),
		mimeType: z
			.string()
			.nullable()
			.describe(
				"Artifact media type when the publisher supplied one; null preserves artifacts created before media-type capture.",
			),
		uri: z.string(),
	}),
	state: z.enum(["active", "stale"]),
	whyPresent: z.strictObject({
		type: ConversationCapabilitySchema.shape.whyPresent.shape.type,
		actorId: z.string(),
		attachedAt: z.string(),
	}),
	authority: z.literal("context_only"),
});
export type ConversationArtifactPin = z.infer<
	typeof ConversationArtifactPinSchema
>;

/**
 * Who started a Home conversation: a human operator at an interactive surface,
 * or machine traffic (MCP probes, smoke tests, crons, tedis, coding agents).
 *
 * Classified from the originating request's authenticated principal class at
 * turn ingress — never from the conversation title, which a human is free to
 * make look like anything.
 */
export const HomeConversationOriginSchema = z.enum(["human", "agent"]);
export type HomeConversationOrigin = z.infer<
	typeof HomeConversationOriginSchema
>;

/**
 * Read a conversation's origin with the ONE safe default: absent means human.
 *
 * Absent is the normal case for every conversation that existed before the
 * stamp shipped (nothing was backfilled) and for the fail-soft legacy
 * event-window derivation. Consumers must route absent to `human` — treating
 * it as `agent` would hide the operator's entire existing history.
 */
export function homeConversationOrigin(conversation: {
	origin?: HomeConversationOrigin | null;
}): HomeConversationOrigin {
	return conversation.origin === "agent" ? "agent" : "human";
}

export const HomeConversationSchema = z.object({
	match: z.string().optional(),
	id: z.string(),
	organizationId: z.string(),
	title: z.string().nullable().optional(),
	status: z.enum(["active", "archived", "deleted"]).default("active"),
	channel: z.string().nullable().optional(),
	lastMessageAt: z.string().nullable().optional(),
	messageCount: z.number().int().nonnegative().optional(),
	createdAt: z.string(),
	updatedAt: z.string().nullable().optional(),
	/**
	 * Pin marker — non-null ISO timestamp when pinned, null/absent otherwise.
	 * Org-durable and shared across Tedix OS + CLI (set via `kernelRuntime.pinConversation`);
	 * each surface sorts pinned-first in its own read.
	 */
	pinnedAt: z.string().nullable().optional(),
	/**
	 * Conversation-origin stamp. Optional on purpose: absent/null is
	 * "unstamped", which every pre-stamp row is, and it reads as `human`. Go
	 * through {@link homeConversationOrigin} instead of testing this field.
	 */
	origin: HomeConversationOriginSchema.nullable().optional(),
	/** Durable Workspace association. Null/absent means an organization Home thread. */
	workspaceId: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Absent/null for organization Home threads and historical conversations created before Workspace association shipped.",
		),
	/** Last selected Workspace workpiece, retained for session switching/provenance. */
	workpiece: z
		.object({ kind: z.enum(["gadget", "output"]), id: z.string() })
		.nullable()
		.optional()
		.describe(
			"Absent/null when the Workspace conversation has no selected app or Output.",
		),
	metadata: RuntimeMetadataSchema.optional(),
});
export type HomeConversation = z.infer<typeof HomeConversationSchema>;

export const HomeMessageSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	conversationId: z.string(),
	runId: z.string().optional(),
	delegatedTediId: z.string().optional(),
	childRunId: z.string().optional(),
	role: TediMessageRoleSchema,
	status: TediMessageStatusSchema,
	content: z.string().default(""),
	attachments: z.array(TediMessageAttachmentSchema).optional(),
	runtime: TediRuntimeRefSchema.optional(),
	createdAt: z.string(),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type HomeMessage = z.infer<typeof HomeMessageSchema>;

export const ListHomeConversationsInputSchema = z.strictObject({
	organizationId: z.string().optional(),
	conversationId: z
		.string()
		.min(1)
		.optional()
		.describe(
			"Read one exact persisted conversation, independent of list pagination.",
		),
	limit: z.number().int().positive().max(500).optional(),
	cursor: ConversationListCursorSchema.optional(),
	search: z.string().optional(),
	channel: z.string().optional(),
	includeArchived: z.boolean().optional(),
	excludeAutomated: z.boolean().optional(),
	/** Restrict the conversation projection to one canonical Workspace. */
	workspaceId: z
		.string()
		.optional()
		.describe(
			"Omitted for the organization-wide Home list; set by Workspace surfaces to isolate their durable sessions.",
		),
});
export type ListHomeConversationsInput = z.infer<
	typeof ListHomeConversationsInputSchema
>;

export const ReadHomeMessagesInputSchema = z.object({
	organizationId: z.string().optional(),
	conversationId: z.string(),
	limit: z.number().int().positive().max(500).optional(),
	cursor: z.string().optional(),
});
export type ReadHomeMessagesInput = z.infer<typeof ReadHomeMessagesInputSchema>;

export const ListHomeConversationWaitsInputSchema = z
	.object({
		organizationId: z.string().optional(),
		conversationId: z.string().min(1),
	})
	.strict();

/** An active event trigger that will wake a tedi in this conversation. */
export const HomeConversationWaitSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	providerId: z.string(),
	appName: z.string().nullable(),
	eventName: z.string(),
	followsRun: z.boolean().optional(),
	createdAt: z.string(),
	checkInAt: z.iso.datetime().nullable().optional(),
});
export type HomeConversationWait = z.infer<typeof HomeConversationWaitSchema>;

export const StopHomeConversationWaitInputSchema = z
	.object({
		organizationId: z.string().optional(),
		conversationId: z.string().min(1),
		subscriptionId: z.string().min(1),
	})
	.strict();

/**
 * The conversation-scoped sibling of {@link ReadHomeRunEventsInputSchema}:
 * pages the durable kernel events that carry NO run id — the
 * `conversation.updated` overlay family (rename, pin, archive/restore,
 * auto-title) plus the permanent-delete tombstone marker. Offsets are
 * ordinals over the conversation's run-free event set ordered by
 * (created_at, id), so the cursor contract is identical to a run stream's.
 */
export const ReadHomeConversationEventsInputSchema = z.object({
	organizationId: z.string().optional(),
	conversationId: z.string().min(1),
	offset: z.number().int().nonnegative().optional(),
	// Bound one offset page; absent means the server page size, matching
	// readRunEvents.
	limit: z.number().int().positive().optional(),
	waitMs: z.number().int().min(0).max(30000).optional(),
});
export type ReadHomeConversationEventsInput = z.infer<
	typeof ReadHomeConversationEventsInputSchema
>;
