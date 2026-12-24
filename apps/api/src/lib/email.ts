import { SHARED_TEDI_EMAIL_DOMAIN } from "@tedix/api-contract/schemas/tedi-email";
import { defaultTreeAdapter, parseFragment } from "parse5";
import { safeExceptionTopology } from "./safe-log-metadata";
/**
 * Outbound Email
 *
 * Cloudflare Email Service is the canonical outbound transport. The `EMAIL`
 * binding is configured on apps/api and sends from the onboarded Tedix domain.
 *
 * Public API:
 *   sendTransactionalEmail(env, params)      — sender used by
 *                                                tediEmail.sendEmail.
 */

export const NO_REPLY_EMAIL = `noreply@${SHARED_TEDI_EMAIL_DOMAIN}`;

interface EmailRecipient {
	email: string;
	name?: string;
}

export interface TransactionalEmailParams {
	from: EmailRecipient;
	to: EmailRecipient[];
	cc?: EmailRecipient[];
	bcc?: EmailRecipient[];
	subject: string;
	text?: string;
	html?: string;
	replyTo?: EmailRecipient;
	headers?: Record<string, string>;
}

export type TransactionalEmailResult =
	| {
			ok: true;
			sent: true;
			messageId?: string;
			provider: "cloudflare";
	  }
	| {
			ok: false;
			sent: false;
			reason: string;
			provider: "cloudflare";
	  };

interface MinimalEmailEnv {
	EMAIL?: SendEmail;
}

export async function sendTransactionalEmail(
	env: MinimalEmailEnv,
	params: TransactionalEmailParams,
	{ throwOnFailure = false } = {},
): Promise<TransactionalEmailResult> {
	if (!env.EMAIL) {
		if (throwOnFailure) throw new Error("EMAIL binding unavailable");
		return {
			ok: false,
			sent: false,
			reason: "EMAIL binding unavailable",
			provider: "cloudflare",
		};
	}
	return sendViaCloudflare(env.EMAIL, params, throwOnFailure);
}

async function sendViaCloudflare(
	emailBinding: SendEmail,
	params: TransactionalEmailParams,
	throwOnFailure: boolean,
): Promise<TransactionalEmailResult> {
	const text = params.text ?? htmlEmailText(params.html ?? "");
	try {
		const result = await emailBinding.send({
			from: toCloudflareAddress(params.from),
			to: params.to.map(toCloudflareAddress),
			subject: params.subject,
			text,
			...(params.cc?.length ? { cc: params.cc.map(toCloudflareAddress) } : {}),
			...(params.bcc?.length
				? { bcc: params.bcc.map(toCloudflareAddress) }
				: {}),
			...(params.html ? { html: params.html } : {}),
			...(params.replyTo
				? { replyTo: toCloudflareAddress(params.replyTo) }
				: {}),
			...(params.headers && Object.keys(params.headers).length > 0
				? { headers: params.headers }
				: {}),
		});
		return {
			ok: true,
			sent: true,
			messageId: result.messageId,
			provider: "cloudflare",
		};
	} catch (err) {
		if (throwOnFailure) throw err;
		console.error(`[email] Cloudflare Email Service send failed`, {
			exception: safeExceptionTopology(err),
		});
		return {
			ok: false,
			sent: false,
			reason:
				err instanceof Error
					? err.message
					: "Cloudflare Email Service send failed",
			provider: "cloudflare",
		};
	}
}

function toCloudflareAddress(recipient: EmailRecipient): string | EmailAddress {
	const name = recipient.name?.trim();
	return name ? { email: recipient.email, name } : recipient.email;
}

export function htmlEmailText(html: string): string {
	const pending = parseFragment(html).childNodes.reverse();
	const text: string[] = [];
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (defaultTreeAdapter.isTextNode(node)) {
			text.push(node.value);
		} else if (
			defaultTreeAdapter.isElementNode(node) &&
			node.tagName !== "script" &&
			node.tagName !== "style"
		) {
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				pending.push(node.childNodes[i]!);
			}
		}
	}
	return text.join(" ").replace(/\s+/g, " ").trim();
}
