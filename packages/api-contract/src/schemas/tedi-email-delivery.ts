import * as z from "zod";
import {
	EmailAuthResultsSchema,
	EmailIngressDecisionSchema,
	EmailSenderTrustSchema,
} from "./tedi-email";
import { EmailRecipientSchema } from "./tedi-email-messages";

export const InboundEmailInputSchema = z.object({
	slug: z.string().optional(),
	from: EmailRecipientSchema,
	subject: z.string(),
	body: z.string(),
	to: EmailRecipientSchema,
	cc: z.array(EmailRecipientSchema).max(50).optional(),
	bcc: z.array(EmailRecipientSchema).max(50).optional(),
	replyTo: EmailRecipientSchema.optional(),
	rawR2Key: z.string().optional(),
	htmlR2Key: z.string().optional(),
	rawSize: z.number().int().nonnegative().optional(),
	spamScore: z.number().optional(),
	authResults: EmailAuthResultsSchema.optional(),
	attachments: z
		.array(
			z.object({
				filename: z.string().optional(),
				contentType: z.string().optional(),
				size: z.number().int().nonnegative().optional(),
				r2Key: z.string().optional(),
				contentId: z.string().optional(),
				disposition: z.string().optional(),
			}),
		)
		.optional(),
	messageId: z.string().optional(),
	inReplyTo: z.string().optional(),
	references: z.array(z.string()).optional(),
	deliveryKey: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional()
		.describe(
			"Digest of the parts of a message that stay the same when the sender retries. One mailbox row is stored per key.",
		),
});

export const InboundEmailOutputSchema = z.object({
	delivered: z
		.boolean()
		.describe(
			"True when the message is durably persisted in the mailbox; does not acknowledge runtime wake or model execution.",
		),
	threadId: z.string().optional(),
	messageId: z.string().optional(),
	alreadyHandled: z
		.boolean()
		.optional()
		.describe(
			"True when an earlier delivery of this message already finished its runtime dispatch; do not dispatch again.",
		),
	senderTrust: EmailSenderTrustSchema.optional().describe(
		"Sender verdict for a persisted message: trusted only for an allowlisted, member or same-organization tedi address that passed DKIM or DMARC for its domain.",
	),
	ingressDecision: EmailIngressDecisionSchema.optional().describe(
		"deliver wakes the runtime; quarantine keeps the message for triage, marks it spam and must not wake the model.",
	),
});

export const RecordEmailOutcomeInputSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("worker_dispatch"),
		messageId: z.string().uuid(),
		result: z.enum([
			"sdk_returned",
			"no_route",
			"skipped",
			"failed",
			"unknown",
		]),
		elapsedMs: z.number().int().min(0).max(86_400_000),
	}),
	z.object({
		kind: z.literal("runtime_turn"),
		tediId: z.string().uuid(),
		messageIdHeader: z.string().min(1).max(998),
		runId: z.string().min(1).max(512),
		result: z.enum(["completed", "failed", "unknown"]),
		elapsedMs: z.number().int().min(0).max(86_400_000),
		replied: z
			.boolean()
			.nullable()
			.describe(
				"Null when the runtime did not observe a terminal reply result.",
			),
	}),
]);

export const RecordEmailOutcomeOutputSchema = z.object({
	id: z.string(),
	messageId: z.string().uuid(),
	duplicate: z.boolean(),
});

export const SendEmailInputSchema = z
	.object({
		tediId: z.string().uuid().optional(),
		appSlug: z.string().min(1).max(64).optional(),
		to: z.array(EmailRecipientSchema).min(1).max(50),
		cc: z.array(EmailRecipientSchema).max(50).optional(),
		bcc: z.array(EmailRecipientSchema).max(50).optional(),
		subject: z.string().min(1).max(998),
		text: z.string().optional(),
		html: z.string().optional(),
		replyTo: EmailRecipientSchema.optional(),
		threadId: z.string().uuid().optional(),
		inReplyToMessageId: z.string().uuid().optional(),
		/**
		 * Narrowing only: when true the API sends only if every recipient
		 * is on this tedi's trusted list, read from storage at send time.
		 * The MCP gateway sets it when it skipped the card for that reason.
		 */
		trustedRecipientsOnly: z.boolean().optional(),
	})
	.refine((d) => Boolean(d.tediId) || Boolean(d.appSlug), {
		message: "Either tediId or appSlug is required",
	})
	.refine((d) => Boolean(d.text) || Boolean(d.html), {
		message: "Either text or html body is required",
	})
	.refine(
		(d) => d.to.length + (d.cc?.length ?? 0) + (d.bcc?.length ?? 0) <= 50,
		{
			message: "Cloudflare Email Service supports at most 50 total recipients",
		},
	);

export const SendEmailOutputSchema = z.object({
	ok: z.boolean(),
	sent: z.boolean(),
	messageId: z.string().optional(),
	provider: z.literal("cloudflare"),
	/** The mail service's reason when it did not accept the send. */
	reason: z.string().max(500).optional(),
	emailMessageId: z.string().optional(),
	threadId: z.string().optional(),
});

export const ReplyEmailInputSchema = z
	.object({
		tediId: z.string().uuid(),
		threadId: z.string().uuid().optional(),
		messageId: z.string().uuid().optional(),
		subject: z.string().min(1).max(998).optional(),
		text: z.string().optional(),
		html: z.string().optional(),
		cc: z.array(EmailRecipientSchema).max(49).optional(),
		bcc: z.array(EmailRecipientSchema).max(49).optional(),
		replyTo: EmailRecipientSchema.optional(),
		/**
		 * Narrowing only: when true the API sends only if every recipient
		 * is on this tedi's trusted list, read from storage at send time.
		 * The MCP gateway sets it when it skipped the card for that reason.
		 */
		trustedRecipientsOnly: z.boolean().optional(),
	})
	.refine((d) => Boolean(d.threadId) || Boolean(d.messageId), {
		message: "threadId or messageId is required",
	})
	.refine((d) => Boolean(d.text) || Boolean(d.html), {
		message: "Either text or html body is required",
	})
	.refine((d) => 1 + (d.cc?.length ?? 0) + (d.bcc?.length ?? 0) <= 50, {
		message: "Cloudflare Email Service supports at most 50 total recipients",
	});

export const ReplyEmailOutputSchema = z.object({
	ok: z.boolean(),
	sent: z.boolean(),
	provider: z.literal("cloudflare"),
	/** The mail service's reason when it did not accept the reply. */
	reason: z.string().max(500).optional(),
	providerMessageId: z.string().optional(),
	emailMessageId: z.string().optional(),
	threadId: z.string(),
});
