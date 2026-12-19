import * as z from "zod";
import {
	EmailMessageSchema,
	EmailRecipientSchema,
} from "./tedi-email-messages";

export const EmailThreadStatusSchema = z.enum([
	"open",
	"archived",
	"spam",
	"all",
]);

export const EmailThreadSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	organizationId: z.string(),
	subjectNorm: z.string(),
	participants: z.array(EmailRecipientSchema).nullable().optional(),
	lastMessageAt: z.string(),
	status: z.enum(["open", "archived", "spam"]),
	labels: z.array(z.string()).nullable().optional(),
	unreadCount: z.number(),
	/** Verified-sender threads and unverified-sender threads never mix. */
	senderTrust: z.enum(["trusted", "untrusted"]),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});

export const EmailThreadSummarySchema = EmailThreadSchema.extend({
	latestMessage: EmailMessageSchema.nullable(),
});
