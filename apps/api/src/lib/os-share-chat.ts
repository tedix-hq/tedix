/**
 * The calls a chat guest link makes without an account: open it in one
 * browser, read the chat, and leave a message for the person who shared it.
 * Every refusal is the same 404 as an unknown link.
 */

import {
	GUEST_CHAT_MESSAGE_MAX,
	parseGuestChatResourceId,
} from "@tedix/api-contract/schemas/os-guest-chat";
import {
	getOsShareLinkById,
	getOsShareLinkByTokenHash,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import { touchOsShareSession } from "@tedix/db/queries/os-share-guests";
import {
	areChatGuestLinksEnabled,
	claimChatShareSession,
} from "@tedix/db/queries/os-share-chats";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { requireWorkspaceRuntime } from "../services/workspace-runtime";
import { generateOsShareToken, hashOsShareToken } from "./os-share-redemption";

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,128}$/;

function answer(body: unknown, status = 200): Response {
	return Response.json(body, {
		status,
		headers: { "Cache-Control": "no-store" },
	});
}

const notFound = () => answer({ error: "not_found" }, 404);

/** A chat link that may be used now, with the chat it names. */
async function liveChatLink(
	db: DbQueryClient,
	link: OsShareLinkRow | undefined,
	now: string,
) {
	if (
		!link ||
		link.resourceType !== "chat" ||
		link.revokedAt !== null ||
		link.disabledAt !== null ||
		!link.expiresAt ||
		link.expiresAt <= now
	)
		return null;
	const chat = parseGuestChatResourceId(link.resourceId);
	if (!chat || !(await areChatGuestLinksEnabled(db, link.organizationId)))
		return null;
	return {
		link,
		expiresAt: link.expiresAt,
		conversationId: chat.conversationId,
		scope: {
			organizationId: link.organizationId,
			workspaceId: chat.workspaceId,
		},
	};
}

/** The link secret to this browser's session, once. */
export async function handleChatGuestOpen(
	db: DbQueryClient,
	token: string,
): Promise<Response> {
	if (!TOKEN_SHAPE.test(token)) return notFound();
	const now = new Date().toISOString();
	const live = await liveChatLink(
		db,
		await getOsShareLinkByTokenHash(db, await hashOsShareToken(token)),
		now,
	);
	if (!live) return notFound();
	const sessionToken = generateOsShareToken();
	const session = await claimChatShareSession(db, {
		linkId: live.link.id,
		sessionTokenHash: await hashOsShareToken(sessionToken),
		now,
		expiresAt: live.expiresAt,
	});
	return session ? answer({ sessionToken }) : notFound();
}

async function sessionChat(db: DbQueryClient, sessionToken: string) {
	if (!TOKEN_SHAPE.test(sessionToken)) return null;
	const now = new Date().toISOString();
	const session = await touchOsShareSession(
		db,
		await hashOsShareToken(sessionToken),
		now,
	);
	if (!session) return null;
	return liveChatLink(
		db,
		await getOsShareLinkById(db, session.shareLinkId),
		now,
	);
}

/** A chat that may no longer be shown ends its link for good. */
async function endLink(db: DbQueryClient, link: OsShareLinkRow) {
	await revokeOsShareLink(db, {
		organizationId: link.organizationId,
		shareLinkId: link.id,
	});
	return notFound();
}

export async function handleChatGuestRead(
	env: object,
	db: DbQueryClient,
	sessionToken: string,
): Promise<Response> {
	const live = await sessionChat(db, sessionToken);
	if (!live) return notFound();
	const read = await requireWorkspaceRuntime(env).readGuestChat(
		live.scope,
		live.conversationId,
		live.link.createdById,
	);
	if (read.refusal !== null) return endLink(db, live.link);
	const { refusal: _refusal, ...view } = read;
	return answer({
		...view,
		pending: view.pending.map(({ id, text }) => ({ id, text })),
		expiresAt: live.expiresAt,
	});
}

export async function handleChatGuestSend(
	env: object,
	db: DbQueryClient,
	sessionToken: string,
	text: string,
): Promise<Response> {
	const message = text.trim();
	if (!message || message.length > GUEST_CHAT_MESSAGE_MAX)
		return answer({ error: "invalid_message" }, 400);
	const live = await sessionChat(db, sessionToken);
	if (!live) return notFound();
	const result = await requireWorkspaceRuntime(env).submitGuestChatMessage(
		live.scope,
		live.conversationId,
		live.link.createdById,
		message,
	);
	if (result === "held") return answer({ held: true });
	if (result === "full") return answer({ error: "too_many_waiting" }, 429);
	return endLink(db, live.link);
}
