import * as z from "zod";

export const CHAT_PIN_NOTE_MAX = 140;
/** A chat keeps at most this many pinned messages. */
export const CHAT_PIN_LIMIT = 50;

/** Which message of a turn: the one that started it, the reply, or one added while the reply ran. */
export const WorkspaceChatPinTargetSchema = z.object({
	turnId: z.string().min(1).max(200),
	part: z.enum(["message", "reply"]),
	/** Only for a message added while the reply ran. */
	messageId: z.string().min(1).max(200).optional(),
});
export type WorkspaceChatPinTarget = z.infer<
	typeof WorkspaceChatPinTargetSchema
>;

/** `note: null` unpins; a string pins the message or changes its note. */
export const WorkspaceChatPinChangeSchema = WorkspaceChatPinTargetSchema.extend(
	{
		note: z.string().trim().max(CHAT_PIN_NOTE_MAX).nullable(),
	},
);
export type WorkspaceChatPinChange = z.infer<
	typeof WorkspaceChatPinChangeSchema
>;

export type WorkspaceChatPin = WorkspaceChatPinTarget & {
	note: string;
	/** The start of the pinned message, as plain text. */
	excerpt: string;
	pinnedBy: string;
	pinnedAt: string;
};
