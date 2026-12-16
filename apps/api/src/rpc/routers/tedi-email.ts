/**
 * oRPC Tedi Email Router
 *
 * Inbound: apps/tedi-runtime email() -> API_SERVICE binding -> durable mailbox ->
 *           runtime ingress separately forwards through the Agents email SDK.
 * Outbound: tedi runtime / tenant apps -> API -> durable outbox ->
 *           Cloudflare Email Service.
 */

import { implement } from "@orpc/server";
import { tediEmailContract } from "@tedix/api-contract/contracts/tedi-email";
import { getActiveMemberByEmail } from "@tedix/db/queries/organization-members";
import { getActiveTediEmailAddressByAddress } from "@tedix/db/queries/tedi-email/addresses";
import { ingestInboundTediEmail } from "@tedix/db/queries/tedi-email/delivery";
import { recordTediEmailOutcome } from "@tedix/db/queries/tedi-email/events";
import {
	countRecentInboundTediEmailMessages,
	findUniqueInboundTediEmailMessageIdentityByHeader,
	getTediEmailAttachment,
	getTediEmailMessage,
	getInboundTediEmailMessageIdentity,
} from "@tedix/db/queries/tedi-email/messages";
import { normalizeEmailRecipient } from "@tedix/db/queries/tedi-email/recipients";
import {
	getTediEmailThread,
	listTediEmailThreads,
	markTediEmail,
	searchTediEmail,
	TediEmailTargetNotFoundError,
} from "@tedix/db/queries/tedi-email/threads";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import {
	decideIngress,
	evaluateSenderTrust,
	INBOUND_EMAIL_POLICY,
	parseInboundRoutingPolicy,
} from "../../lib/inbound-email-policy";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth, withServiceAuth } from "../orpc-forwarded-identity";
import { requireTediEmailAccess } from "./tedi-email-access";
import {
	createAddress,
	deleteAddress,
	listAddresses,
	listAddressRequests,
	provisionAddress,
	updateAddress,
} from "./tedi-email-addresses";
import { replyEmail, sendEmail } from "./tedi-email-send";
import {
	addTrustedRecipient,
	listTrustedRecipients,
	resolveTrustedRecipientSend,
	revokeTrustedRecipient,
} from "./tedi-email-trusted-recipients";

const os = implement(tediEmailContract).$context<BaseContext>();
const serviceAuthed = os.use(withServiceAuth);
const authed = os.use(withAuth);

// =============================================================================
// HELPERS
// =============================================================================
function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.slice(i, i + chunkSize));
	}
	return btoa(binary);
}

async function readEmailObjectBytes(
	context: BaseContext,
	key: string,
	maxBytes: number,
): Promise<{
	bytes?: Uint8Array;
	contentType?: string | null;
	size?: number | null;
	truncated: boolean;
}> {
	const bucket = context.env.TEDI_R2_BUCKET;
	if (!bucket) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"TEDI_R2_BUCKET unavailable",
		);
	}
	const object = await bucket.get(key);
	if (!object) {
		throw createError(ErrorCodes.NOT_FOUND, "Stored email object not found");
	}
	const size = object.size ?? null;
	if (size != null && size > maxBytes) {
		return {
			contentType: object.httpMetadata?.contentType,
			size,
			truncated: true,
		};
	}
	const buffer = await object.arrayBuffer();
	const bytes = new Uint8Array(buffer);
	if (bytes.byteLength > maxBytes) {
		return {
			contentType: object.httpMetadata?.contentType,
			size: bytes.byteLength,
			truncated: true,
		};
	}
	return {
		bytes,
		contentType: object.httpMetadata?.contentType,
		size: size ?? bytes.byteLength,
		truncated: false,
	};
}

// =============================================================================
// INBOUND EMAIL
// =============================================================================

const inboundEmail = serviceAuthed.inboundEmail.handler(
	async ({ input, context }) => {
		const { from, subject, body } = input;
		const to = normalizeEmailRecipient(input.to);
		const toAddress = to.email;

		// Addresses are opt-in: only an active `tedi_email_addresses` row
		// receives mail. `{slug}@tedix.tech` is provisioned explicitly through
		// `requestAddress`/`provisionAddress`, never implied from a tedi slug.
		const routedAddress = await getActiveTediEmailAddressByAddress(
			context.db,
			toAddress,
		);
		const tedi = routedAddress
			? await getTediById(context.db, routedAddress.tediId)
			: null;
		if (!routedAddress || !tedi) {
			console.warn(
				`[Email] No active tedi address found for recipient: ${toAddress}`,
			);
			return { delivered: false };
		}
		const tediId = routedAddress.tediId;
		const organizationId = tedi.organizationId;

		const policy = parseInboundRoutingPolicy(routedAddress.routingPolicy);
		const fromEmail = normalizeEmailRecipient(from).email;
		const [member, senderAddress] = await Promise.all([
			getActiveMemberByEmail(context.db, organizationId, fromEmail),
			getActiveTediEmailAddressByAddress(context.db, fromEmail),
		]);
		const senderTrust = evaluateSenderTrust({
			fromEmail,
			authResults: input.authResults,
			policy,
			isOrganizationMember: member !== undefined,
			isOrganizationTediAddress:
				senderAddress?.organizationId === organizationId,
		});
		const recentUntrustedCount =
			senderTrust === "untrusted"
				? await countRecentInboundTediEmailMessages(context.db, {
						tediId,
						organizationId,
						sinceIso: new Date(
							Date.now() - INBOUND_EMAIL_POLICY.untrustedRateWindowMs,
						).toISOString(),
						excludeFromAddrs: policy.allowedSenders.filter(
							(entry) => !entry.startsWith("@"),
						),
					})
				: 0;
		const ingressDecision = decideIngress({
			senderTrust,
			spamScore: input.spamScore,
			policy,
			recentUntrustedCount,
		});

		const stored = await ingestInboundTediEmail(context.db, {
			tediId,
			organizationId,
			to,
			from,
			cc: input.cc,
			bcc: input.bcc,
			replyTo: input.replyTo,
			subject,
			textBody: body,
			senderTrust,
			rawR2Key: input.rawR2Key,
			htmlR2Key: input.htmlR2Key,
			rawSize: input.rawSize,
			spamScore: input.spamScore,
			attachments: input.attachments,
			messageIdHeader: input.messageId,
			inReplyTo: input.inReplyTo,
			references: input.references,
		});
		const supportIntake =
			routedAddress.routingPolicy?.supportIntake === true
				? await (
						await import("../../services/support-email")
					).stageSupportEmail(context, {
						organizationId,
						tediId,
						messageId: stored.message.id,
						threadId: stored.thread.id,
						subject,
					})
				: null;
		const effectiveDecision = supportIntake
			? ("quarantine" as const)
			: ingressDecision;
		if (effectiveDecision === "quarantine") {
			// Persisted for operator triage, filed as spam, never woken.
			await markTediEmail(context.db, {
				tediId,
				organizationId,
				threadId: stored.thread.id,
				spam: true,
			});
		}

		// Acknowledge durable mailbox persistence. Runtime ingress separately
		// forwards a delivered message through the Agents SDK to wake the runtime.
		return {
			delivered: true,
			threadId: stored.thread.id,
			messageId: stored.message.id,
			senderTrust,
			ingressDecision: effectiveDecision,
		};
	},
);

const recordOutcome = serviceAuthed.recordOutcome.handler(
	async ({ input, context }) => {
		let message: Awaited<ReturnType<typeof getInboundTediEmailMessageIdentity>>;
		if (input.kind === "worker_dispatch") {
			message = await getInboundTediEmailMessageIdentity(
				context.db,
				input.messageId,
			);
		} else {
			const resolved = await findUniqueInboundTediEmailMessageIdentityByHeader(
				context.db,
				{
					tediId: input.tediId,
					messageIdHeader: input.messageIdHeader,
				},
			);
			if (resolved.status === "ambiguous") {
				throw createError(
					ErrorCodes.CONFLICT,
					"Email Message-ID resolves to multiple mailbox messages",
				);
			}
			message = resolved.status === "found" ? resolved.message : null;
		}
		if (!message) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Inbound email message not found",
			);
		}
		try {
			const receipt = await recordTediEmailOutcome(context.db, {
				...input,
				message,
			});
			return { ...receipt, messageId: message.id };
		} catch (error) {
			if (
				error instanceof Error &&
				error.message === "Conflicting email outcome observation"
			) {
				throw createError(ErrorCodes.CONFLICT, error.message);
			}
			throw error;
		}
	},
);

// =============================================================================
// MAILBOX READ / TRIAGE
// =============================================================================

const listInbox = authed.listInbox
	.use(AUTHZ.messagingRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		return listTediEmailThreads(context.db, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			status: input.status ?? "open",
			unread: input.unread,
			query: input.query,
			cursor: input.cursor,
			limit: input.limit,
		});
	});

const readThread = authed.readThread
	.use(AUTHZ.messagingRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const result = await getTediEmailThread(context.db, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			threadId: input.threadId,
		});
		if (!result)
			throw createError(ErrorCodes.NOT_FOUND, "Email thread not found");
		if (input.markRead) {
			await markTediEmail(context.db, {
				tediId: input.tediId,
				organizationId: tedi.organizationId,
				threadId: input.threadId,
				read: true,
			});
			const reread = await getTediEmailThread(context.db, {
				tediId: input.tediId,
				organizationId: tedi.organizationId,
				threadId: input.threadId,
			});
			if (reread) return reread;
		}
		return result;
	});

const search = authed.search
	.use(AUTHZ.messagingRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const results = await searchTediEmail(context.db, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			query: input.query,
			limit: input.limit,
		});
		return { results };
	});

const mark = authed.mark
	.use(withAuthorization("tedis:update", "mcp:messaging.write"))
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		try {
			return await markTediEmail(context.db, {
				tediId: input.tediId,
				organizationId: tedi.organizationId,
				threadId: input.threadId,
				messageId: input.messageId,
				read: input.read,
				archived: input.archived,
				spam: input.spam,
			});
		} catch (err) {
			if (err instanceof TediEmailTargetNotFoundError) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Email message or thread not found",
				);
			}
			throw err;
		}
	});

const getAttachment = authed.getAttachment
	.use(AUTHZ.messagingRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const result = await getTediEmailAttachment(context.db, {
			attachmentId: input.attachmentId,
			tediId: input.tediId,
			organizationId: tedi.organizationId,
		});
		if (!result) {
			throw createError(ErrorCodes.NOT_FOUND, "Email attachment not found");
		}
		if (!result.attachment.r2Key) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Attachment bytes were not stored for this message",
			);
		}

		const object = await readEmailObjectBytes(
			context,
			result.attachment.r2Key,
			input.maxBytes ?? 1_000_000,
		);
		return {
			attachment: result.attachment,
			messageId: result.message.id,
			contentBase64: object.bytes ? bytesToBase64(object.bytes) : undefined,
			contentType: object.contentType ?? result.attachment.contentType,
			size: object.size ?? result.attachment.size,
			truncated: object.truncated,
		};
	});

const getMessageSource = authed.getMessageSource
	.use(AUTHZ.messagingRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const message = await getTediEmailMessage(context.db, {
			messageId: input.messageId,
			tediId: input.tediId,
			organizationId: tedi.organizationId,
		});
		if (!message) {
			throw createError(ErrorCodes.NOT_FOUND, "Email message not found");
		}
		const key = input.part === "raw" ? message.rawR2Key : message.htmlR2Key;
		if (!key) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Stored ${input.part} source is unavailable for this message`,
			);
		}

		const object = await readEmailObjectBytes(
			context,
			key,
			input.maxBytes ?? 250_000,
		);
		return {
			messageId: message.id,
			part: input.part,
			content: object.bytes
				? new TextDecoder("utf-8").decode(object.bytes)
				: undefined,
			contentType:
				object.contentType ??
				(input.part === "raw" ? "message/rfc822" : "text/html"),
			size: object.size,
			truncated: object.truncated,
		};
	});

// =============================================================================
// ROUTER EXPORT
// =============================================================================

export const tediEmailContractRouter = os.router({
	inboundEmail,
	recordOutcome,
	listInbox,
	readThread,
	search,
	mark,
	getAttachment,
	getMessageSource,
	listAddresses,
	listAddressRequests,
	createAddress,
	updateAddress,
	deleteAddress,
	provisionAddress,
	sendEmail,
	replyEmail,
	listTrustedRecipients,
	addTrustedRecipient,
	revokeTrustedRecipient,
	resolveTrustedRecipientSend,
});
