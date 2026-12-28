import * as z from "zod";

/**
 * What one person did with one chat, kept by the workspace so it follows them
 * across devices. Pin and archive are shared by everyone and live elsewhere.
 */
export const WorkspaceChatStateFields = {
	/** Set while the person has put the chat under Settled; new activity clears it. */
	settledAt: z.string().optional(),
	/** The chat stays hidden until then, or until new activity clears it. */
	snoozedUntil: z.string().optional(),
	/** Set when the person marked the chat unread; opening it clears it. */
	unreadAt: z.string().optional(),
};

export const WorkspaceChatStateSchema = z.object({
	conversationId: z.string(),
	...WorkspaceChatStateFields,
});
export type WorkspaceChatPersonState = z.infer<typeof WorkspaceChatStateSchema>;

/** A change to one person's state; a field left out stays as it is. */
export const WorkspaceChatStateChangeSchema = z.object({
	settled: z.boolean().optional(),
	/** A future time; null wakes the chat. */
	snoozedUntil: z.iso.datetime().nullable().optional(),
	unread: z.boolean().optional(),
});
export type WorkspaceChatStateChange = z.infer<
	typeof WorkspaceChatStateChangeSchema
>;
