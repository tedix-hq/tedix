import * as z from "zod";

const conversationId = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);

export const WorkspaceChatActionSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("rename"),
		conversationId,
		title: z.string().trim().min(1).max(200),
	}),
	z.object({
		type: z.literal("pin"),
		conversationId,
		pinned: z.boolean(),
	}),
	z.object({
		type: z.literal("archive"),
		conversationId,
		archived: z.boolean(),
	}),
	z.object({ type: z.literal("delete"), conversationId }),
]);

export type WorkspaceChatAction = z.infer<typeof WorkspaceChatActionSchema>;
