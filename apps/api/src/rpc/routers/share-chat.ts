/**
 * Sharing one chat with a guest, for the signed-in side: make the link, see
 * what the guest sent, approve or dismiss it, and stop sharing.
 */

import {
	GUEST_CHAT_TTL_MS,
	type GuestChatState,
	guestChatResourceId,
} from "@tedix/api-contract/schemas/os-guest-chat";
import {
	createOsShareLink,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import {
	areChatGuestLinksEnabled,
	getLiveChatShareLink,
	hasChatShareSession,
} from "@tedix/db/queries/os-share-chats";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import {
	generateOsSharePublicId,
	generateOsShareToken,
	hashOsShareToken,
} from "../../lib/os-share-redemption";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { authorOs, queryDb, readOs } from "./share-link-shared";
import { resolveCreator } from "./workspace-request-context";

const REFUSALS = {
	personal_account:
		"This chat read information available only in a private chat, so it cannot be shared.",
	archived: "Restore this chat before sharing it.",
	gone: "This chat no longer exists.",
	no_access: "You need to be able to send messages here to share this chat.",
} as const;

/** Only a signed-in person shares a chat or decides what a guest sends. */
function requirePerson(context: BaseContext): string {
	const creator = resolveCreator(context);
	if (creator.kind !== "user")
		throw createError(ErrorCodes.FORBIDDEN, "Only a person can share a chat");
	return creator.id;
}

async function chatContext(
	context: BaseContext,
	input: { workspaceId: string; conversationId: string },
) {
	const organizationId = requireOrgId(context);
	const userId = requirePerson(context);
	const db = queryDb(context);
	const runtime = requireWorkspaceRuntime(context.env);
	const scope = { organizationId, workspaceId: input.workspaceId };
	const [refusal, enabled, link] = await Promise.all([
		runtime.guestChatRefusal(scope, input.conversationId, userId),
		areChatGuestLinksEnabled(db, organizationId),
		getLiveChatShareLink(db, {
			organizationId,
			resourceId: guestChatResourceId(input.workspaceId, input.conversationId),
			now: new Date().toISOString(),
		}),
	]);
	return { organizationId, userId, db, runtime, scope, refusal, enabled, link };
}

async function endLink(
	chat: Awaited<ReturnType<typeof chatContext>>,
	conversationId: string,
) {
	if (!chat.link) return;
	await revokeOsShareLink(chat.db, {
		organizationId: chat.organizationId,
		shareLinkId: chat.link.id,
	});
	await chat.runtime.clearGuestChatRequests(chat.scope, conversationId);
}

export const chatsGet = readOs.shares.chats.get.handler(
	async ({ input, context }): Promise<GuestChatState> => {
		const chat = await chatContext(context, input);
		// Not someone who sends here: they learn nothing about the link.
		if (chat.refusal === "no_access")
			return {
				enabled: chat.enabled,
				refusal: chat.refusal,
				share: null,
				requests: [],
			};
		const link = chat.enabled ? chat.link : undefined;
		const mine = link?.createdById === chat.userId;
		return {
			enabled: chat.enabled,
			refusal: chat.refusal,
			share:
				link?.expiresAt && !chat.refusal
					? {
							expiresAt: link.expiresAt,
							opened: await hasChatShareSession(chat.db, link.id),
							mine,
						}
					: null,
			requests:
				mine && !chat.refusal
					? await chat.runtime.guestChatRequests(
							chat.scope,
							input.conversationId,
						)
					: [],
		};
	},
);

export const chatsCreate = authorOs.shares.chats.create.handler(
	async ({ input, context }) => {
		const chat = await chatContext(context, input);
		if (!chat.enabled)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Your organization turned guest links off.",
			);
		if (chat.refusal)
			throw createError(ErrorCodes.CONFLICT, REFUSALS[chat.refusal]);
		const organization = await getOrganizationProfile(
			chat.db,
			chat.organizationId,
		);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		// One chat has one link: a new one ends the last, and its browser.
		await endLink(chat, input.conversationId);
		const token = generateOsShareToken();
		const now = Date.now();
		const expiresAt = new Date(now + GUEST_CHAT_TTL_MS).toISOString();
		const row = await createOsShareLink(chat.db, {
			id: crypto.randomUUID(),
			publicId: generateOsSharePublicId(),
			organizationId: chat.organizationId,
			resourceType: "chat",
			resourceId: guestChatResourceId(input.workspaceId, input.conversationId),
			tokenHash: await hashOsShareToken(token),
			access: "anyone_with_link",
			role: "viewer",
			revisionMode: "living",
			createdByKind: "user",
			createdById: chat.userId,
			createdAt: new Date(now).toISOString(),
			expiresAt,
		});
		const launcher = new URL(context.env.OS_URL || "https://os.tedix.dev");
		// The secret sits after "#", so it never reaches a server log.
		return {
			shareId: row.id,
			url: `${launcher.protocol}//${organization.slug}.${launcher.host}/guest-chat#${token}`,
			expiresAt,
		};
	},
);

export const chatsStop = authorOs.shares.chats.stop.handler(
	async ({ input, context }) => {
		const chat = await chatContext(context, input);
		// Anyone who can send here may stop it, whatever the chat read since.
		if (chat.refusal === "no_access")
			throw createError(ErrorCodes.FORBIDDEN, REFUSALS.no_access);
		await endLink(chat, input.conversationId);
		return { stopped: !!chat.link, shareId: chat.link?.id ?? null };
	},
);

export const chatsDecide = authorOs.shares.chats.decide.handler(
	async ({ input, context }) => {
		const chat = await chatContext(context, input);
		if (!chat.enabled || chat.refusal || !chat.link)
			throw createError(ErrorCodes.CONFLICT, "This chat is no longer shared.");
		if (chat.link.createdById !== chat.userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the person who shared this chat decides what the guest sends.",
			);
		const request = await chat.runtime.takeGuestChatRequest(
			chat.scope,
			input.conversationId,
			input.requestId,
		);
		if (!request)
			throw createError(
				ErrorCodes.CONFLICT,
				"That message was already decided.",
			);
		return {
			shareId: chat.link.id,
			decision: input.decision,
			text: input.decision === "send" ? request.text : null,
		};
	},
);
