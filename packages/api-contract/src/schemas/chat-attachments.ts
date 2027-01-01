import * as z from "zod";
import { TediMessageAttachmentSchema } from "./cognitive-runtime";

/** Bounded upload lane; chat frames carry only private references. */
export const CHAT_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const CHAT_ATTACHMENT_MAX_COUNT = 5;
export const CHAT_ATTACHMENT_REF_PREFIX = "tedix-attachment:";
export const UploadHomeAttachmentInputSchema =
	TediMessageAttachmentSchema.extend({
		content: z
			.string()
			.min(1)
			.max(Math.ceil(CHAT_ATTACHMENT_MAX_BYTES / 3) * 4 + 128),
		fileName: z.string().min(1).max(255),
		mimeType: z.string().min(1).max(100),
		type: z.enum(["image", "file"]),
	});

/**
 * One file of one message in a Home conversation. `sentAt` is the message's own
 * time, which finds it without reading the whole history.
 */
export const ReadHomeAttachmentInputSchema = z.object({
	conversationId: z.string().min(1),
	messageId: z.string().min(1),
	sentAt: z.string().min(1),
	index: z.coerce
		.number()
		.int()
		.min(0)
		.max(CHAT_ATTACHMENT_MAX_COUNT - 1),
});
