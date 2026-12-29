import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import { getOutboundPolicy } from "@tedix/db/queries/work-items/outbound-policy";
import { call } from "@orpc/server";
import { SendEmailInputSchema } from "@tedix/api-contract/schemas/tedi-email-delivery";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { hasRequiredScope, userHoldsPermission } from "../orpc-authorization";
import type {
	OutboundRecord,
	OutboundState,
} from "@tedix/api-contract/schemas/outbound";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import {
	listGmailSenders,
	outboundGmailCredential,
	outboundMime,
	sendOutboundGmail,
	OutboundGmailNotSentError,
	readOutboundReply,
	checkSentMailReadAccess,
} from "../../services/outbound-gmail";
import { human, record, save } from "./work-outbound-records";

export async function listOutboundAccounts(
	context: BaseContext,
	from?: string,
) {
	await human(context);
	const policy = await getOutboundPolicy(context.db, requireOrgId(context));
	const accounts = await listConnectionInstances(context.db, {
		userId: context.user!.sub!,
	});
	const choices = await Promise.all(
		accounts
			.filter((account) => account.providerId === policy.gmailProviderId)
			.map(async (account) => {
				let label = "Gmail account (address unverified)";
				let readAccess: "verified" | "denied" | "unknown" = "unknown";
				try {
					const token = await outboundGmailCredential(
						context,
						account.providerId,
						account.id,
						from ? "compose" : "read",
					);
					if (from) {
						const senders = await listGmailSenders(token);
						const sender = senders.find(
							(row) => row.sendAsEmail.toLowerCase() === from.toLowerCase(),
						);
						const primary = senders.find((row) => row.isPrimary);
						if (!sender || !primary) return null;
						const qualifier =
							sender.treatAsAlias === false && !sender.isPrimary
								? " (delegated address)"
								: "";
						return {
							id: account.id,
							label: primary.sendAsEmail + qualifier,
							readAccess,
						};
					}
					const response = await fetch(
						"https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress",
						{
							headers: { Authorization: `Bearer ${token}` },
							signal: AbortSignal.timeout(5000),
						},
					);
					if (response.ok) {
						const profile = (await response.json()) as {
							emailAddress?: string;
						};
						if (profile.emailAddress) label = profile.emailAddress;
					}
					readAccess = await checkSentMailReadAccess(token);
				} catch {
					if (from) return null;
					// Keep the account selectable so import can show its actual failure.
				}
				return { id: account.id, label, readAccess };
			}),
	);
	return choices.filter((choice) => choice !== null);
}

export async function checkOutboundOutcome(
	context: BaseContext,
	workItemId: string,
) {
	const actor = await human(context);
	const current = await record(context, workItemId);
	const state = current.outbound;
	const unknown = { status: "unknown" as const, receipt: null };
	if (actor.id !== state.ownerUserId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the owner can check an outbound reply",
		);
	if (
		state.status !== "sent" ||
		!state.providerReceipt ||
		!state.connectionInstanceId ||
		!(await getDecisionLearningConfig(context.db, requireOrgId(context)))
			.enabled
	)
		return unknown;
	try {
		const policy = await getOutboundPolicy(context.db, requireOrgId(context));
		if (!policy.gmailProviderId) return unknown;
		const token = await outboundGmailCredential(
			context,
			policy.gmailProviderId,
			state.connectionInstanceId,
			"read",
		);
		const reply = await readOutboundReply(token, state.providerReceipt);
		if (!reply) return { status: "waiting" as const, receipt: null };
		await recordObservedLearningInteraction(context, {
			organizationId: requireOrgId(context),
			clientEventId: `outbound-reply:${current.workItemId}:${reply}`,
			eventKind: "accepted",
			surface: "outbound_outcome",
			targetType: "work_item",
			targetId: current.workItemId,
			tediId: state.reviewerTediId,
			metadata: {
				decisionClass: state.draft.topic,
				projectId: current.projectId,
				channel: state.draft.channel,
				personId: state.draft.recipient,
				outcome: "replied",
				providerReceipt: reply,
			},
		});
		return { status: "replied" as const, receipt: reply };
	} catch {
		return unknown;
	}
}

export async function prepareOutboundDelivery(
	context: BaseContext,
	state: OutboundState,
	connectionInstanceId: string | undefined,
	sender: OutboundState["sender"],
) {
	const { draft, author } = state;
	if (sender === "author_inbox") {
		if (
			draft.channel !== "email" ||
			draft.from ||
			author.type !== "tedi" ||
			connectionInstanceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Only a tedi-authored email can use its author's inbox",
			);
		if (
			!userHoldsPermission(context, "integrations:manage") ||
			!hasRequiredScope(context, "mcp:messaging.write")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"You do not have permission to send from this inbox",
			);
		const tedi = await getTediByIdForOrganization(
			context.db,
			author.id,
			requireOrgId(context),
		);
		if (
			!context.env.EMAIL ||
			!tedi?.slug ||
			tedi.retiredAt ||
			tedi.status === "paused"
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The author's inbox is unavailable",
			);
		const mail = SendEmailInputSchema.safeParse({
			tediId: author.id,
			to: [{ email: draft.recipient }],
			subject: draft.subject,
			text: draft.body,
		});
		if (!mail.success || /[\r\n]/.test(draft.subject))
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"Confirm one recipient email and a single-line subject before sending",
			);
		return {
			send: async () => {
				const { sendEmail } = await import("./tedi-email-send");
				const result = await call(sendEmail, mail.data, { context });
				return result.ok && result.sent ? result.messageId : undefined;
			},
		};
	}
	const policy = await getOutboundPolicy(context.db, requireOrgId(context));
	if (
		draft.channel !== "email" ||
		!policy.gmailProviderId ||
		!connectionInstanceId
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Select your Gmail account with compose consent, or choose I'll send",
		);
	const raw = outboundMime(draft);
	const token = await outboundGmailCredential(
		context,
		policy.gmailProviderId,
		connectionInstanceId,
	);
	return { send: () => sendOutboundGmail(token, raw, draft.from) };
}

export async function deliverOutbound(
	context: BaseContext,
	current: OutboundRecord,
	previous: OutboundState,
	delivery: Awaited<ReturnType<typeof prepareOutboundDelivery>>,
) {
	let receipt: string | undefined;
	try {
		receipt = await delivery.send();
	} catch (error) {
		if (error instanceof OutboundGmailNotSentError) {
			// Nothing reached Gmail's send call: reopen the same decision.
			await save(context, current, previous, "send_not_started");
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		// A provider may have sent despite a timeout. Never retry automatically.
	}
	const status = receipt ? "sent" : "send_unknown";
	return save(
		context,
		current,
		{
			...current.outbound,
			status,
			providerReceipt: receipt,
		},
		status,
		{
			body: previous.draft.body,
			before: previous.draft.body,
			resolves: true,
		},
	);
}
