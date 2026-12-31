import * as z from "zod";
import {
	MarkInboxUpdatesReadInputSchema,
	ReaderTodaySchema,
	ResourceNewsChoiceSchema,
	ResourceNewsTargetSchema,
} from "./workspace-unread";

const workspaceId = z.string().uuid();
const chatId = z.string().min(1).max(200);

/**
 * A chat's own read and notification controls for the person who sent the
 * turn. A workspace left out means the one the chat is in.
 */
export const WorkspaceChatAttentionActionSchema = z.discriminatedUnion("type", [
	/** Unread counts for every workspace, or one workspace's chats and files. */
	z.strictObject({
		type: z.literal("unread"),
		workspaceId: workspaceId.optional(),
	}),
	z.strictObject({
		type: z.literal("mark_read"),
		workspaceId: workspaceId.optional(),
		/** One chat of this workspace; leave out for the whole workspace. */
		chatId: chatId.optional(),
		/** Every workspace at once. */
		everywhere: z.literal(true).optional(),
	}),
	MarkInboxUpdatesReadInputSchema.extend({
		type: z.literal("mark_updates_read"),
	}),
	z.strictObject({
		type: z.literal("chat_notifications"),
		chatId,
		on: z.boolean(),
	}),
	z.strictObject({
		type: z.literal("resource_news"),
		target: ResourceNewsTargetSchema,
	}),
	z.strictObject({
		type: z.literal("set_resource_news"),
		target: ResourceNewsTargetSchema,
		choice: ResourceNewsChoiceSchema,
	}),
	z.strictObject({
		type: z.literal("notifications"),
		today: ReaderTodaySchema.optional(),
	}),
	z.strictObject({ type: z.literal("settings") }),
	z.strictObject({
		type: z.literal("mute"),
		/** A project to mute instead of a workspace. */
		projectId: z.string().uuid().optional(),
		workspaceId: workspaceId.optional(),
		muted: z.boolean(),
		/** A workspace mute that ends by itself. */
		hours: z
			.number()
			.positive()
			.max(24 * 30)
			.optional(),
	}),
	z.strictObject({ type: z.literal("test_notification") }),
]);
export type WorkspaceChatAttentionAction = z.infer<
	typeof WorkspaceChatAttentionActionSchema
>;

export const WorkspaceChatAttentionInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	/** The chat's workspace, which only the sender may be able to open. */
	workspaceId: z.string().min(1),
	senderSubject: z.string().min(1),
	action: WorkspaceChatAttentionActionSchema,
});
export type WorkspaceChatAttentionInput = z.input<
	typeof WorkspaceChatAttentionInputSchema
>;
