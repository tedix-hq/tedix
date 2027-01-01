/**
 * Where a message sent from outside the chat screen goes: `tedix ask`, the MCP
 * ask tool, a goal and the command line. The run that answers it is a kernel
 * run; its conversation is a chat of the person who asked, in the workspace
 * that keeps that person's own chats.
 */
import type {
	AskedChatMessage,
	AskedChatMessageResult,
} from "@tedix/api-contract/schemas/person-chat-turns";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import {
	getKernelRuntimeRun,
	hasKernelRunInConversation,
	listKernelRuntimeRuns,
} from "@tedix/db/queries/kernel-run-reads";
import { optionalString } from "@tedix/worker-kit/text";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext, ChatPerson } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";
import {
	chatWorkspaceId,
	isEphemeralHomeConversation,
} from "../rpc/routers/kernel/conversation-ids";
import { defaultHomeConversationIdForCaller } from "../rpc/routers/kernel/conversation-origin";
import { stripLocalTerminalContext } from "../rpc/routers/kernel/context-history";
import { stripDelegationOutcome } from "../rpc/routers/kernel/delegation-outcome";
import { plainDelegationFailureContent } from "../rpc/routers/kernel/run-store-content";
import {
	deterministicUuidFromKeyedDigest,
	nonNullRecord,
} from "../rpc/routers/kernel/runtime-shared";
import { getChatsOsWorkspace } from "./os-default-workspace";
import { privateChatWorkspaceId } from "./person-chat";
import { requireWorkspaceRuntime } from "./workspace-runtime";

type CallerContext = Pick<
	BaseContext,
	| "authType"
	| "browserAgentSeat"
	| "chatPerson"
	| "externalAgentPrincipalId"
	| "gatewayEndUserId"
	| "organizationId"
	| "ownerHostSessionId"
	| "startedOnSchedule"
	| "tediId"
	| "userMembershipKind"
	| "workspaceAgentTurnId"
> & { headers?: Headers; user?: { sub?: string } };

/**
 * The person whose chat this caller writes in. Null for a tedi, an API key, a
 * browser agent, a skill run and a scheduled start: no person is talking, so
 * their runs belong to no chat.
 */
export function chatPersonOf(context: CallerContext): ChatPerson | null {
	if (context.chatPerson) return context.chatPerson;
	if (
		context.tediId ||
		context.browserAgentSeat ||
		context.workspaceAgentTurnId ||
		context.startedOnSchedule ||
		context.headers?.has("X-Tedix-Skill-Run-Id") ||
		context.headers?.has("X-Tedix-Request-Run-Id")
	)
		return null;
	// A coding agent asks for the person whose sign-in it uses.
	if (context.externalAgentPrincipalId)
		return context.gatewayEndUserId
			? {
					personId: context.gatewayEndUserId,
					agentId: context.externalAgentPrincipalId,
				}
			: null;
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.userMembershipKind === "external_agent" ||
		context.userMembershipKind === "browser_agent"
	)
		return null;
	return {
		personId: context.user.sub,
		...(context.ownerHostSessionId ? { byAgent: true as const } : {}),
	};
}

/** An older Home chat of this name that still exists. */
async function olderHomeChat(
	db: BaseContext["db"],
	input: { organizationId: string; conversationId: string },
) {
	const row = await getKernelConversation(db, input).catch((error: unknown) => {
		console.warn("asked_chat_lookup_failed", {
			organizationId: input.organizationId,
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Conversation access is temporarily unavailable. Try again.",
		);
	});
	return row?.deletedAt ? undefined : row;
}

/** The same conversation name always finds the same chat of this person. */
async function askedConversationId(
	workspaceId: string,
	organizationId: string,
	person: ChatPerson,
	name: string,
): Promise<string> {
	const chatId = await deterministicUuidFromKeyedDigest(
		"asked-chat",
		JSON.stringify([
			organizationId,
			person.personId,
			person.agentId ?? null,
			name,
		]),
	);
	return `ws:${workspaceId}:${chatId}`;
}

/**
 * The conversation a new message goes to. `chat` names the person whose chat
 * it is, and is null for a run with no chat and for an older Home chat that
 * still exists. `own` is true when the chat is the caller's by construction.
 */
export async function askedConversation(
	context: CallerContext & Pick<BaseContext, "db">,
	input: { organizationId: string; conversationId?: string },
): Promise<{ conversationId: string; chat: ChatPerson | null; own: boolean }> {
	const { organizationId } = input;
	const name =
		input.conversationId ?? defaultHomeConversationIdForCaller(context);
	const person =
		organizationId === context.organizationId ? chatPersonOf(context) : null;
	if (chatWorkspaceId(name)) {
		if (!person)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This chat belongs to a workspace. Send the message in that workspace.",
			);
		return { conversationId: name, chat: person, own: false };
	}
	if (
		input.conversationId &&
		(await olderHomeChat(context.db, { organizationId, conversationId: name }))
	)
		return { conversationId: name, chat: null, own: false };
	if (!person || isEphemeralHomeConversation(name))
		return { conversationId: name, chat: null, own: false };
	const workspaceId =
		(
			await getChatsOsWorkspace(context.db, {
				organizationId,
				ownerUserId: person.personId,
			})
		)?.id ??
		(await privateChatWorkspaceId(context, {
			organizationId,
			personId: person.personId,
		}));
	return {
		conversationId: await askedConversationId(
			workspaceId,
			organizationId,
			person,
			name,
		),
		chat: person,
		own: true,
	};
}

/** The conversation a caller means when it reads or changes one by name. */
export async function findAskedConversation(
	context: CallerContext & Pick<BaseContext, "db">,
	input: { organizationId: string; conversationId: string },
): Promise<string> {
	const { organizationId, conversationId } = input;
	const person = chatPersonOf(context);
	if (
		!person ||
		organizationId !== context.organizationId ||
		chatWorkspaceId(conversationId) ||
		(await olderHomeChat(context.db, input))
	)
		return conversationId;
	const workspace = await getChatsOsWorkspace(context.db, {
		organizationId,
		ownerUserId: person.personId,
	});
	if (!workspace) return conversationId;
	const asked = await askedConversationId(
		workspace.id,
		organizationId,
		person,
		conversationId,
	);
	return (await hasKernelRunInConversation(context.db, {
		organizationId,
		conversationId: asked,
	}))
		? asked
		: conversationId;
}

/** The chat a run was asked in, saved on the run when it starts. */
export function runAskedChat(metadata: unknown): ChatPerson | null {
	const saved = nonNullRecord(nonNullRecord(metadata)?.askedChat);
	const personId = optionalString(saved?.personId);
	if (!personId) return null;
	const agentId = optionalString(saved?.agentId);
	const answersRunId = optionalString(saved?.answersRunId);
	return {
		personId,
		...(answersRunId ? { answersRunId } : {}),
		...(agentId ? { agentId } : {}),
		...(saved?.byAgent === true ? { byAgent: true as const } : {}),
	};
}

/**
 * The chat of a run that no message starts, such as the one that reports
 * finished background work: its reply belongs to the newest message asked there.
 */
export async function latestAskedChat(
	db: BaseContext["db"],
	input: { organizationId: string; conversationId: string },
): Promise<ChatPerson | null> {
	if (!chatWorkspaceId(input.conversationId)) return null;
	for (const run of await listKernelRuntimeRuns(db, {
		...input,
		orderBy: "created",
		limit: 20,
	})) {
		const chat = runAskedChat(run.metadata);
		if (chat) return { ...chat, answersRunId: chat.answersRunId ?? run.id };
	}
	return null;
}

const SEND_ATTEMPTS = 3;
/** Each move of a chat leaves one forward address. */
const MAX_MOVES = 5;

async function sendToChat(
	env: object,
	input: { organizationId: string; conversationId: string },
	message: (chatId: string) => AskedChatMessage,
): Promise<AskedChatMessageResult["status"]> {
	const startWorkspaceId = chatWorkspaceId(input.conversationId);
	if (!startWorkspaceId) throw new Error("Not a workspace chat");
	let workspaceId: string = startWorkspaceId;
	let chatId = input.conversationId.slice(
		input.conversationId.lastIndexOf(":") + 1,
	);
	for (let attempt = 1, moves = 0; ;) {
		const result: AskedChatMessageResult = await requireWorkspaceRuntime(env)
			.recordAskedMessage(
				{ organizationId: input.organizationId, workspaceId },
				message(chatId),
			)
			.catch((error: unknown) => {
				if (attempt >= SEND_ATTEMPTS) throw error;
				return { status: "busy" } as const;
			});
		if (result.status === "moved" && moves < MAX_MOVES) {
			moves += 1;
			({ workspaceId, chatId } = result);
			continue;
		}
		if (result.status !== "busy" || attempt >= SEND_ATTEMPTS)
			return result.status;
		await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
		attempt += 1;
	}
}

type MessageEvent = {
	id: string;
	kind: string;
	organizationId: string;
	conversationId: string;
	runId?: string | null;
	messageId?: string | null;
	payload?: unknown;
};

/**
 * Shows a message event of an asked run in the person's chat. The run and its
 * records are already saved and stay the source of truth, so a chat that
 * cannot be reached is logged and never fails the run.
 */
export async function showInAskedChat(
	context: Pick<BaseContext, "db" | "env">,
	event: MessageEvent,
	known?: ChatPerson | null,
): Promise<void> {
	const { organizationId, conversationId, runId } = event;
	if (!runId || !chatWorkspaceId(conversationId)) return;
	const payload = nonNullRecord(event.payload);
	const content = optionalString(payload?.content) ?? "";
	try {
		const chat =
			known ??
			runAskedChat(
				(await getKernelRuntimeRun(context.db, { id: runId, organizationId }))
					?.metadata,
			);
		if (!chat) return;
		const messageId = event.messageId ?? event.id;
		let status: AskedChatMessageResult["status"];
		if (event.kind === "message.received") {
			const files = Array.isArray(payload?.attachments)
				? payload.attachments.map(
						(file) =>
							`[File: ${optionalString(nonNullRecord(file)?.name) ?? "attachment"}]`,
					)
				: [];
			const text = [stripLocalTerminalContext(content).trim(), ...files]
				.filter(Boolean)
				.join("\n");
			if (!text) return;
			status = await sendToChat(
				context.env,
				{ organizationId, conversationId },
				(chatId) => ({
					chatId,
					personId: chat.personId,
					runId,
					text,
					...(chat.agentId || chat.byAgent ? { byAgent: true as const } : {}),
				}),
			);
		} else {
			if (payload?.role !== undefined && payload.role !== "assistant") return;
			const text = (
				messageId === `${runId}:async-completion:assistant`
					? plainDelegationFailureContent(stripDelegationOutcome(content))
					: content
			).trim();
			if (!text) return;
			status = await sendToChat(
				context.env,
				{ organizationId, conversationId },
				(chatId) => ({
					chatId,
					personId: chat.personId,
					runId: chat.answersRunId ?? runId,
					reply: { messageId, text },
				}),
			);
		}
		if (status !== "saved")
			console.warn("asked_chat_message_not_shown", {
				organizationId,
				runId,
				kind: event.kind,
				status,
			});
	} catch (error) {
		console.warn("asked_chat_message_failed", {
			organizationId,
			runId,
			kind: event.kind,
			exception: safeExceptionTopology(error),
		});
	}
}
