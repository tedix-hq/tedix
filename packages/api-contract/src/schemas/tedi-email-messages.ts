import * as z from "zod";

export const EmailRecipientSchema = z.object({
	email: z.string().email(),
	name: z.string().min(1).max(200).optional(),
});

export const EmailAttachmentSchema = z.object({
	id: z.string(),
	messageId: z.string(),
	filename: z.string().nullable().optional(),
	contentType: z.string().nullable().optional(),
	size: z.number().nullable().optional(),
	r2Key: z.string().nullable().optional(),
	contentId: z.string().nullable().optional(),
	disposition: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
});

export const EmailMessageSchema = z.object({
	id: z.string(),
	threadId: z.string(),
	tediId: z.string(),
	organizationId: z.string(),
	direction: z.enum(["inbound", "outbound"]),
	fromAddr: z.string(),
	from: EmailRecipientSchema,
	to: z.array(EmailRecipientSchema),
	cc: z.array(EmailRecipientSchema).nullable().optional(),
	bcc: z.array(EmailRecipientSchema).nullable().optional(),
	replyTo: EmailRecipientSchema.nullable().optional(),
	subject: z.string(),
	bodyPreview: z.string().nullable().optional(),
	textBody: z.string().nullable().optional(),
	htmlR2Key: z.string().nullable().optional(),
	rawR2Key: z.string().nullable().optional(),
	messageIdHeader: z.string().nullable().optional(),
	inReplyTo: z.string().nullable().optional(),
	references: z.array(z.string()).nullable().optional(),
	providerMessageId: z.string().nullable().optional(),
	receivedAt: z.string().nullable().optional(),
	sentAt: z.string().nullable().optional(),
	readAt: z.string().nullable().optional(),
	archivedAt: z.string().nullable().optional(),
	status: z.enum(["received", "sent", "failed"]),
	attachments: z.array(EmailAttachmentSchema).optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
