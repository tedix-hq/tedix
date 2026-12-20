import { implement } from "@orpc/server";
import { tediEmailContract } from "@tedix/api-contract/contracts/tedi-email";
import {
	decideTrustedRecipientSend,
	normalizeTrustedRecipientAddress,
	type TrustedRecipientValue,
} from "@tedix/api-contract/utils/email-trusted-recipients";
import { getTediEmailMessage } from "@tedix/db/queries/tedi-email/messages";
import { normalizeEmailRecipient } from "@tedix/db/queries/tedi-email/recipients";
import { getTediEmailThread } from "@tedix/db/queries/tedi-email/threads";
import {
	addTediEmailTrustedRecipient,
	listTediEmailTrustedRecipients,
	revokeTediEmailTrustedRecipient,
} from "@tedix/db/queries/tedi-email/trusted-recipients";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withServiceAuth } from "../service-auth";
import { actorLabel, requireTediEmailAccess } from "./tedi-email-access";

const os = implement(tediEmailContract).$context<BaseContext>();
const serviceAuthed = os.use(withServiceAuth);
const authed = os.use(withAuth);

/** Resolves who a reply goes to from the stored thread, never from the caller. */
export async function resolveReplyTarget(
	context: BaseContext,
	input: {
		tediId: string;
		organizationId: string;
		threadId?: string;
		messageId?: string;
	},
) {
	const threadIdFromMessage = input.messageId
		? (
				await getTediEmailMessage(context.db, {
					messageId: input.messageId,
					tediId: input.tediId,
					organizationId: input.organizationId,
				})
			)?.threadId
		: undefined;
	const threadId = input.threadId ?? threadIdFromMessage;
	if (!threadId) {
		throw createError(ErrorCodes.NOT_FOUND, "Email reply target not found");
	}

	const thread = await getTediEmailThread(context.db, {
		threadId,
		tediId: input.tediId,
		organizationId: input.organizationId,
	});
	if (!thread)
		throw createError(ErrorCodes.NOT_FOUND, "Email thread not found");

	const original =
		(input.messageId
			? thread.messages.find((message) => message.id === input.messageId)
			: undefined) ??
		[...thread.messages]
			.reverse()
			.find((message) => message.direction === "inbound");
	if (!original) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"No inbound message found to reply to",
		);
	}

	const to = normalizeEmailRecipient(
		original.direction === "inbound"
			? (original.from ?? original.fromAddr)
			: (original.replyTo ?? original.to[0] ?? ""),
	);
	if (!to.email) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Reply target has no recipient address",
		);
	}
	return { threadId, original, to };
}

async function decideStoredTrustedRecipientSend(
	context: BaseContext,
	input: {
		tediId: string;
		organizationId: string;
		actingTediId: string | null;
		to?: readonly TrustedRecipientValue[];
		cc?: readonly TrustedRecipientValue[];
		bcc?: readonly TrustedRecipientValue[];
	},
) {
	const trusted = await listTediEmailTrustedRecipients(context.db, {
		organizationId: input.organizationId,
		tediId: input.tediId,
	});
	return decideTrustedRecipientSend({
		senderTediId: input.tediId,
		actingTediId: input.actingTediId,
		recipients: { to: input.to, cc: input.cc, bcc: input.bcc },
		trusted,
	});
}

/**
 * Defense in depth for a send the gateway let through without a card: the
 * trusted list is read from storage at send time, so a recipient revoked
 * after the gateway's check is refused here.
 */
export async function assertTrustedRecipientsOnly(
	context: BaseContext,
	input: {
		tediId: string;
		organizationId: string;
		to: readonly TrustedRecipientValue[];
		cc?: readonly TrustedRecipientValue[];
		bcc?: readonly TrustedRecipientValue[];
	},
): Promise<void> {
	const decision = await decideStoredTrustedRecipientSend(context, {
		...input,
		actingTediId: input.tediId,
	});
	if (!decision.trusted) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Not sent: ${decision.reason}. This email needs a human approval.`,
		);
	}
	console.info(
		JSON.stringify({
			event: "tedi_email.trusted_recipient_send",
			reason: decision.reason,
			organizationId: input.organizationId,
			tediId: input.tediId,
			recipientCount: decision.addresses.length,
			actor: actorLabel(context),
		}),
	);
}

/** Owners and admins manage the list; a tedi can never trust recipients for itself. */
function requireTrustedRecipientAdmin(context: BaseContext): void {
	if (context.authType === "tedi") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi cannot manage its own trusted email recipients",
		);
	}
}

export const listTrustedRecipients = authed.listTrustedRecipients
	.use(withAuthorization("settings:manage", "mcp:messaging.read"))
	.handler(async ({ input, context }) => {
		requireTrustedRecipientAdmin(context);
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const recipients = await listTediEmailTrustedRecipients(context.db, {
			organizationId: tedi.organizationId,
			tediId: tedi.id,
			includeRevoked: input.includeRevoked,
		});
		return { recipients };
	});

export const addTrustedRecipient = authed.addTrustedRecipient
	.use(withAuthorization("settings:manage", "mcp:messaging.admin"))
	.handler(async ({ input, context }) => {
		requireTrustedRecipientAdmin(context);
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const address = normalizeTrustedRecipientAddress(input.address);
		if (!address) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Use one exact email address; wildcards and domains are not allowed",
			);
		}
		const result = await addTediEmailTrustedRecipient(context.db, {
			organizationId: tedi.organizationId,
			tediId: tedi.id,
			address,
			createdBy: actorLabel(context),
		});
		if (result.created) {
			await emitAuditEvent(context.db, {
				...auditActor(context),
				organizationId: tedi.organizationId,
				action: "tedi.email_trusted_recipient.added",
				resourceType: "tedi_email_trusted_recipient",
				resourceId: result.recipient.id,
				metadata: { tediId: tedi.id },
			});
		}
		return result;
	});

export const revokeTrustedRecipient = authed.revokeTrustedRecipient
	.use(withAuthorization("settings:manage", "mcp:messaging.admin"))
	.handler(async ({ input, context }) => {
		requireTrustedRecipientAdmin(context);
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const recipient = await revokeTediEmailTrustedRecipient(context.db, {
			organizationId: tedi.organizationId,
			tediId: tedi.id,
			id: input.recipientId,
			revokedBy: actorLabel(context),
		});
		if (!recipient) {
			throw createError(ErrorCodes.NOT_FOUND, "Trusted recipient not found");
		}
		await emitAuditEvent(context.db, {
			...auditActor(context),
			organizationId: tedi.organizationId,
			action: "tedi.email_trusted_recipient.revoked",
			resourceType: "tedi_email_trusted_recipient",
			resourceId: recipient.id,
			metadata: { tediId: tedi.id },
		});
		return { recipient };
	});

export const resolveTrustedRecipientSend =
	serviceAuthed.resolveTrustedRecipientSend.handler(
		async ({ input, context }) => {
			const tedi = await getTediById(context.db, input.tediId);
			if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
			const headerOrganizationId = context.headers.get("X-Tedix-Org-Id");
			if (
				(context.organizationId &&
					context.organizationId !== tedi.organizationId) ||
				(headerOrganizationId && headerOrganizationId !== tedi.organizationId)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Access denied to this mailbox",
				);
			}
			const to =
				input.kind === "reply" && !input.to?.length
					? [
							(
								await resolveReplyTarget(context, {
									tediId: tedi.id,
									organizationId: tedi.organizationId,
									threadId: input.threadId,
									messageId: input.messageId,
								})
							).to,
						]
					: (input.to ?? []);
			return decideStoredTrustedRecipientSend(context, {
				tediId: tedi.id,
				organizationId: tedi.organizationId,
				actingTediId: input.actingTediId,
				to,
				cc: input.cc,
				bcc: input.bcc,
			});
		},
	);
