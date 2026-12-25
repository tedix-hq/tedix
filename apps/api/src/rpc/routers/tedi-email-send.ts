import { implement } from "@orpc/server";
import { tediEmailContract } from "@tedix/api-contract/contracts/tedi-email";
import { SHARED_TEDI_EMAIL_DOMAIN } from "@tedix/api-contract/schemas/tedi-email";
import { getAppBySlugForOrg, getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { createOutboundTediEmailMessage } from "@tedix/db/queries/tedi-email/delivery";
import { getTediEmailMessage } from "@tedix/db/queries/tedi-email/messages";
import { getActiveTediSlugById } from "@tedix/db/queries/tedi-slug-lookups";
import {
	htmlEmailText,
	NO_REPLY_EMAIL,
	sendTransactionalEmail,
} from "../../lib/email";
import { withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	assertOrganizationAccess,
	hasEmailProvisioningAuthority,
	requireTediEmailAccess,
} from "./tedi-email-access";
import {
	assertTrustedRecipientsOnly,
	resolveReplyTarget,
} from "./tedi-email-trusted-recipients";

const authed = implement(tediEmailContract)
	.$context<BaseContext>()
	.use(withAuth);

function capitalise(s: string): string {
	if (!s) return s;
	return s.charAt(0).toUpperCase() + s.slice(1);
}

function uniqueHeaderValues(
	values: Array<string | null | undefined>,
): string[] {
	return [
		...new Set(
			values.filter((v): v is string => Boolean(v)).map((v) => v.trim()),
		),
	];
}

function buildReplySubject(subject: string): string {
	return /^re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

function createMessageIdHeader(slug: string): string {
	return `<${crypto.randomUUID()}@${slug}.${SHARED_TEDI_EMAIL_DOMAIN}>`;
}

async function resolveSenderIdentity(
	context: BaseContext,
	input: { tediId?: string; appSlug?: string },
): Promise<{
	name: string;
	email: string;
	slug: string;
	organizationId: string;
	tediId?: string;
} | null> {
	if (input.tediId) {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const tediSlug = await getActiveTediSlugById(context.db, input.tediId);
		if (!tediSlug) return null;
		return {
			name: tedi.displayName ?? `${capitalise(tediSlug)} (Tedi)`,
			email: `${tediSlug}@${SHARED_TEDI_EMAIL_DOMAIN}`,
			slug: tediSlug,
			organizationId: tedi.organizationId,
			tediId: input.tediId,
		};
	}
	if (input.appSlug) {
		const app =
			(context.organizationId
				? await getAppBySlugForOrg(
						context.db,
						input.appSlug,
						context.organizationId,
					)
				: null) ??
			(hasEmailProvisioningAuthority(context)
				? await getAppByUniqueSlug(context.db, input.appSlug)
				: null);
		if (!app) return null;
		assertOrganizationAccess(context, app.organizationId);
		return {
			name: app.name ?? capitalise(input.appSlug),
			email: NO_REPLY_EMAIL,
			slug: input.appSlug,
			organizationId: app.organizationId,
		};
	}
	return null;
}

function outboundEnv(env: CloudflareEnv): {
	EMAIL?: SendEmail;
} {
	return env as { EMAIL?: SendEmail };
}

function assertOutboundEmailConfigured(context: BaseContext): void {
	const env = outboundEnv(context.env);
	if (env.EMAIL) return;
	throw createError(
		ErrorCodes.INTERNAL_SERVER_ERROR,
		"EMAIL binding unavailable",
	);
}

function throwIfNoBackend(context: BaseContext, ok: boolean): void {
	const env = outboundEnv(context.env);
	if (!ok && !env.EMAIL) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"No outbound email backend configured (EMAIL binding unavailable)",
		);
	}
}

function safeObjectSegment(value: string): string {
	return (
		value
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 100) || "item"
	);
}

function todayPrefix(): string {
	return new Date().toISOString().slice(0, 10);
}

async function storeOutboundHtml(
	context: BaseContext,
	input: { slug: string; html?: string | null },
): Promise<string | null> {
	if (!input.html) return null;
	const bucket = context.env.TEDI_R2_BUCKET;
	if (!bucket) return null;
	const key = [
		"email",
		safeObjectSegment(input.slug),
		"outbound",
		todayPrefix(),
		`${crypto.randomUUID()}.html`,
	].join("/");
	await bucket.put(key, input.html, {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});
	return key;
}

export const sendEmail = authed.sendEmail
	.use(withAuthorization("integrations:manage", "mcp:messaging.write"))
	.handler(async ({ input, context }) => {
		const { to, cc, bcc, subject, text, html, replyTo } = input;
		const sender = await resolveSenderIdentity(context, {
			tediId: input.tediId,
			appSlug: input.appSlug,
		});
		if (!sender) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				input.tediId
					? "Tedi not found"
					: `App not found for slug "${input.appSlug}"`,
			);
		}
		if (input.trustedRecipientsOnly) {
			if (!sender.tediId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"trustedRecipientsOnly applies to tedi senders only",
				);
			}
			await assertTrustedRecipientsOnly(context, {
				tediId: sender.tediId,
				organizationId: sender.organizationId,
				to,
				cc,
				bcc,
			});
		}
		assertOutboundEmailConfigured(context);

		let inReplyTo: string | null = null;
		let references: string[] = [];
		let threadId = input.threadId;
		if (input.tediId && input.inReplyToMessageId) {
			const original = await getTediEmailMessage(context.db, {
				messageId: input.inReplyToMessageId,
				tediId: input.tediId,
				organizationId: sender.organizationId,
			});
			if (!original) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Reply target message not found",
				);
			}
			threadId = original.threadId;
			inReplyTo = original.messageIdHeader ?? null;
			references = uniqueHeaderValues([
				...(original.references ?? []),
				original.messageIdHeader,
			]);
		}

		const messageIdHeader = createMessageIdHeader(sender.slug);
		const htmlR2Key = sender.tediId
			? await storeOutboundHtml(context, { slug: sender.slug, html })
			: null;
		const textBody = text ?? (html ? htmlEmailText(html) : null);
		const result = await sendTransactionalEmail(outboundEnv(context.env), {
			from: { name: sender.name, email: sender.email },
			to,
			cc,
			bcc,
			subject,
			text: textBody ?? undefined,
			html,
			replyTo,
			headers: {
				// CF Email Service rejects explicit Message-ID (it generates its own
				// for SPF/DKIM compliance). We preserve our internal id via the X-*
				// header so inbound replies can be correlated back to the outbound
				// thread. In-Reply-To and References ARE on CF's whitelist.
				"X-Tedix-Message-ID": messageIdHeader,
				// RFC 3834: a tedi's mail is machine-generated, so a peer tedi
				// mailbox stores it without waking its model (no reply loops).
				"Auto-Submitted": "auto-replied",
				...(inReplyTo ? { "In-Reply-To": inReplyTo } : {}),
				...(references.length > 0 ? { References: references.join(" ") } : {}),
			},
		});
		throwIfNoBackend(context, result.ok);
		const providerMessageId = result.ok ? result.messageId : undefined;

		let emailMessageId: string | undefined;
		let storedThreadId: string | undefined;
		if (sender.tediId) {
			const stored = await createOutboundTediEmailMessage(context.db, {
				tediId: sender.tediId,
				organizationId: sender.organizationId,
				threadId,
				from: { name: sender.name, email: sender.email },
				to,
				cc,
				bcc,
				replyTo,
				subject,
				textBody,
				htmlR2Key,
				providerMessageId,
				messageIdHeader,
				inReplyTo,
				references,
				status: result.ok ? "sent" : "failed",
			});
			emailMessageId = stored.message.id;
			storedThreadId = stored.thread.id;
		}

		return {
			ok: result.ok,
			sent: result.sent,
			messageId: providerMessageId,
			provider: result.provider,
			...(result.ok ? {} : { reason: result.reason.slice(0, 500) }),
			emailMessageId,
			threadId: storedThreadId,
		};
	});

export const replyEmail = authed.replyEmail
	.use(withAuthorization("integrations:manage", "mcp:messaging.write"))
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const senderSlug = await getActiveTediSlugById(context.db, input.tediId);
		if (!senderSlug) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");

		const { threadId, original, to } = await resolveReplyTarget(context, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			threadId: input.threadId,
			messageId: input.messageId,
		});
		if (input.trustedRecipientsOnly) {
			await assertTrustedRecipientsOnly(context, {
				tediId: input.tediId,
				organizationId: tedi.organizationId,
				to: [to],
				cc: input.cc,
				bcc: input.bcc,
			});
		}
		assertOutboundEmailConfigured(context);

		const fromAddr = `${senderSlug}@${SHARED_TEDI_EMAIL_DOMAIN}`;
		const messageIdHeader = createMessageIdHeader(senderSlug);
		const subject = input.subject ?? buildReplySubject(original.subject);
		const inReplyTo = original.messageIdHeader ?? null;
		const references = uniqueHeaderValues([
			...(original.references ?? []),
			original.messageIdHeader,
		]);
		const htmlR2Key = await storeOutboundHtml(context, {
			slug: senderSlug,
			html: input.html,
		});

		const textBody =
			input.text ?? (input.html ? htmlEmailText(input.html) : null);
		const result = await sendTransactionalEmail(outboundEnv(context.env), {
			from: {
				name: tedi.displayName ?? `${capitalise(senderSlug)} (Tedi)`,
				email: fromAddr,
			},
			to: [to],
			cc: input.cc,
			bcc: input.bcc,
			replyTo: input.replyTo,
			subject,
			text: textBody ?? undefined,
			html: input.html,
			headers: {
				// CF Email Service rejects explicit Message-ID (it generates its own
				// for SPF/DKIM compliance). We preserve our internal id via the X-*
				// header so inbound replies can be correlated back to the outbound
				// thread. In-Reply-To and References ARE on CF's whitelist.
				"X-Tedix-Message-ID": messageIdHeader,
				// RFC 3834: a tedi's mail is machine-generated, so a peer tedi
				// mailbox stores it without waking its model (no reply loops).
				"Auto-Submitted": "auto-replied",
				...(inReplyTo ? { "In-Reply-To": inReplyTo } : {}),
				...(references.length > 0 ? { References: references.join(" ") } : {}),
			},
		});
		throwIfNoBackend(context, result.ok);
		const providerMessageId = result.ok ? result.messageId : undefined;

		const stored = await createOutboundTediEmailMessage(context.db, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			threadId,
			from: {
				name: tedi.displayName ?? `${capitalise(senderSlug)} (Tedi)`,
				email: fromAddr,
			},
			to: [to],
			cc: input.cc,
			bcc: input.bcc,
			replyTo: input.replyTo,
			subject,
			textBody,
			htmlR2Key,
			providerMessageId,
			messageIdHeader,
			inReplyTo,
			references,
			status: result.ok ? "sent" : "failed",
		});

		return {
			ok: result.ok,
			sent: result.sent,
			provider: result.provider,
			...(result.ok ? {} : { reason: result.reason.slice(0, 500) }),
			providerMessageId,
			emailMessageId: stored.message.id,
			threadId: stored.thread.id,
		};
	});
