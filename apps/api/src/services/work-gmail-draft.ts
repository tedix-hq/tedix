import { fetchNamedTenantConnectionToken } from "@tedix/auth/named-connection-tokens";
import { scopesGrantingConsent } from "@tedix/api-contract/utils/provider-capability-profiles";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getConnectionProviderByDescopeAppId } from "@tedix/db/queries/connection-providers";
import { canonicalDigest } from "../lib/blueprint-digest";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { outboundMime } from "./outbound-gmail";

const mailboxUrl = "https://gmail.googleapis.com/gmail/v1/users/me";
const mailboxRefusal = () =>
	createError(
		ErrorCodes.FORBIDDEN,
		"The named Gmail test connection needs verified mailbox identity and Gmail compose consent.",
	);

async function gmail(token: string, path: string, body?: unknown) {
	const response = await fetch(`${mailboxUrl}/${path}`, {
		method: body ? "POST" : "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		...(body ? { body: JSON.stringify(body) } : {}),
		// Workers rejects `redirect: "error"`; a redirect comes back as non-ok.
		redirect: "manual",
		signal: AbortSignal.timeout(8_000),
	});
	if (!response.ok)
		throw new Error(`Gmail refused the request (HTTP ${response.status})`);
	return response;
}

export async function resolveWorkGmailMailbox(
	context: BaseContext,
	input: {
		orgId: string;
		tenantId: string;
		providerAppId: string;
		connectionInstanceId: string;
	},
) {
	const [provider, instance] = await Promise.all([
		getConnectionProviderByDescopeAppId(context.db, input.providerAppId),
		getConnectionInstance(
			context.db,
			{ organizationId: input.orgId },
			input.connectionInstanceId,
			input.providerAppId,
		),
	]);
	// Restricted connection instances need their resource policy checked by
	// their own adapter. This test route cannot override that policy.
	if (
		provider?.id !== "google-gmail" ||
		!instance?.tokenSub ||
		instance.allowedResources != null
	)
		throw mailboxRefusal();
	try {
		const token = await fetchNamedTenantConnectionToken(context.env, {
			appId: input.providerAppId,
			tenantId: input.tenantId,
			externalIdentifier: `tedix_${instance.id}`,
		});
		if (
			!token?.accessToken ||
			!token.id ||
			token.reconnectNeeded ||
			token.tokenSub !== instance.tokenSub ||
			!instance.tokenIds.includes(token.id) ||
			!scopesGrantingConsent("google-gmail-compose", token.scopes ?? []).length
		)
			throw mailboxRefusal();
		const profile = await gmail(
			token.accessToken,
			"profile?fields=emailAddress",
		);
		const { emailAddress } = await profile.json<{ emailAddress?: string }>();
		if (
			typeof emailAddress !== "string" ||
			!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(emailAddress)
		)
			throw mailboxRefusal();
		return {
			token: token.accessToken,
			email: emailAddress,
			digest: await canonicalDigest({
				...input,
				tokenId: token.id,
				tokenSub: token.tokenSub,
				emailAddress,
			}),
		};
	} catch {
		throw mailboxRefusal();
	}
}

export async function createUnsentWorkGmailDraft(
	mailbox: { token: string; email: string },
	content: { subject: string; body: string },
) {
	try {
		const raw = outboundMime({ recipient: mailbox.email, ...content });
		const response = await gmail(mailbox.token, "drafts?fields=id", {
			message: { raw },
		});
		const { id } = await response.json<{ id?: string }>();
		if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(id))
			throw new Error("Missing draft ID");
		const observed = await gmail(
			mailbox.token,
			`drafts/${id}?fields=id,message(labelIds)`,
		);
		const saved = await observed.json<{
			id?: string;
			message?: { labelIds?: string[] };
		}>();
		if (
			saved.id !== id ||
			!saved.message?.labelIds?.includes("DRAFT") ||
			saved.message.labelIds.includes("SENT")
		)
			throw new Error("Draft read-back did not confirm an unsent draft");
		return { draftId: id, sent: false, broadGrantAdded: false };
	} catch {
		// Gmail may have accepted the POST even when its result is unavailable.
		// The approval was consumed before dispatch, so it cannot retry the POST.
		throw createError(
			ErrorCodes.CONFLICT,
			"Gmail did not confirm an unsent draft. Nothing was sent by this action; check the test mailbox before attempting another draft.",
		);
	}
}
