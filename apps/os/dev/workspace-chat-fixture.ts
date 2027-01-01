import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import * as z from "zod";
import type {
	WorkspaceChatPin,
	WorkspaceChatPinChange,
} from "@tedix/api-contract/schemas/workspace-chat-pins";
import {
	markdownLineToPlainText,
	matchingChatSentence,
} from "@tedix/api-contract/utils/markdown-plain-text";
import { searchWords } from "@tedix/api-contract/utils/search-words";
import type {
	WorkspaceChatClientMessage,
	WorkspaceChatServerMessage,
} from "../src/lib/workspace-chat-protocol";
import { parseWorkspaceChatPath } from "../src/lib/workspace-chat-path";
import {
	isSampleMemberHost,
	SAMPLE_MEMBER_IDENTITY,
} from "../src/shared/sample-member";
import { localWorkspaceChat } from "./local-fixtures/search-sample";

const chatSearchFilters = z.object({
	answerTedi: z.string().min(1).max(256).nullable(),
	createdFrom: z.iso.datetime().nullable(),
	createdBefore: z.iso.datetime().nullable(),
});

export function searchFixtureWorkspaceChat(
	workspaceId: string,
	params: URLSearchParams,
) {
	const search = params.get("search")?.trim() ?? "";
	const creation = chatSearchFilters.safeParse({
		answerTedi: params.get("answerTedi"),
		createdFrom: params.get("createdFrom"),
		createdBefore: params.get("createdBefore"),
	});
	if (!creation.success || search.length > 200) return null;
	const { answerTedi, createdFrom, createdBefore } = creation.data;
	const sample = localWorkspaceChat(workspaceId);
	// The sample conversation has a workspace agent answer, no named tedi.
	if (!sample || answerTedi) return [];
	const answersOnly = Boolean(createdFrom || createdBefore);
	if (!searchWords(search).length && (!answersOnly || search)) return [];
	for (const event of sample.events.toReversed()) {
		if (
			event.type !== "assistant.done" &&
			(answersOnly || event.type !== "turn.started")
		)
			continue;
		if (
			(createdFrom && event.at < createdFrom) ||
			(createdBefore && event.at >= createdBefore)
		)
			continue;
		const match = matchingChatSentence(event.text, search);
		if (match) {
			const { id, title, updatedAt } = sample.conversation;
			const newer = sample.events.findLast(
				(next) =>
					next.seq > event.seq &&
					(next.type === "assistant.done" || next.type === "turn.started"),
			);
			return [
				{
					id,
					title,
					updatedAt,
					match,
					matchMessageId: event.turnId,
					matchCreatedAt: event.at,
					newerMessageId: newer && "turnId" in newer ? newer.turnId : undefined,
				},
			];
		}
	}
	return [];
}

/** Pins of the sample chat, shared by both sample members until a restart. */
const samplePins = new Map<string, WorkspaceChatPin[]>();

function pinSample(
	workspaceId: string,
	conversationId: string,
	{ note, ...target }: WorkspaceChatPinChange,
	viewerId: string,
): WorkspaceChatServerMessage {
	const pins = samplePins.get(conversationId) ?? [];
	const same = (pin: WorkspaceChatPin) =>
		pin.turnId === target.turnId && pin.part === target.part;
	const event = localWorkspaceChat(workspaceId)?.events.find(
		(candidate) =>
			candidate.type ===
				(target.part === "reply" ? "assistant.done" : "turn.started") &&
			"turnId" in candidate &&
			candidate.turnId === target.turnId,
	);
	const next = pins.filter((pin) => !same(pin));
	if (note !== null && event && "text" in event)
		next.unshift({
			...target,
			note,
			excerpt: String(event.text)
				.split("\n")
				.map(markdownLineToPlainText)
				.filter(Boolean)
				.join(" ")
				.slice(0, 160),
			pinnedBy: viewerId,
			pinnedAt: new Date().toISOString(),
		});
	samplePins.set(conversationId, next);
	return { type: "chat_pins", conversationId, pins: next };
}

/** Replay saved sample messages without starting a model run. */
export function workspaceChatFixtureReplies(
	message: WorkspaceChatClientMessage,
	workspaceId: string,
	viewerId = "dev-operator",
): WorkspaceChatServerMessage[] {
	const sample = localWorkspaceChat(workspaceId);
	switch (message.type) {
		case "subscribe":
			return [
				{
					type: "hello",
					cursor: sample?.events.at(-1)?.seq ?? 0,
					serverTime: new Date().toISOString(),
					conversations: sample ? [sample.conversation] : [],
					waiting: [],
					viewerId,
				},
				...(sample && sample.conversation.id === message.conversationId
					? sample.events.filter((event) => event.seq > (message.cursor ?? 0))
					: []),
				...(message.conversationId
					? [
							{
								type: "chat_pins" as const,
								conversationId: message.conversationId,
								pins: samplePins.get(message.conversationId) ?? [],
							},
						]
					: []),
				{ type: "caught_up", conversationId: message.conversationId },
			];
		case "read_ledger": {
			const events =
				sample?.conversation.id === message.conversationId
					? sample.events.filter((event) => event.seq < message.before)
					: [];
			return [
				{
					type: "ledger.page",
					conversationId: message.conversationId,
					events: events.slice(-message.limit),
					hasMore: events.length > message.limit,
				},
			];
		}
		case "set_message_pin":
			return [
				pinSample(workspaceId, message.conversationId, message.pin, viewerId),
			];
		case "ping":
			return [{ type: "pong" }];
		default:
			return [
				{
					type: "error",
					code: "sample_data",
					message: "Sample workspace chats are read-only.",
					...("clientTurnId" in message
						? { clientTurnId: message.clientTurnId }
						: {}),
				},
			];
	}
}

/**
 * Answers `/workspace/{id}/chat`, which the sample-data server has no Worker
 * for. Other upgrades, such as Vite's reload socket, are left alone.
 */
export function workspaceChatFixtureUpgrade() {
	const sockets = new WebSocketServer({ noServer: true });
	return (request: IncomingMessage, stream: Duplex, head: Buffer): void => {
		const { pathname } = new URL(request.url ?? "/", "http://localhost");
		const workspaceId = parseWorkspaceChatPath(pathname);
		if (!workspaceId) return;
		const viewerId = isSampleMemberHost(
			new URL(`http://${request.headers.host}`).hostname,
		)
			? SAMPLE_MEMBER_IDENTITY.subject
			: "dev-operator";
		sockets.handleUpgrade(request, stream, head, (socket) => {
			socket.on("error", () => socket.terminate());
			socket.on("message", (data) => {
				const message = JSON.parse(String(data)) as WorkspaceChatClientMessage;
				for (const reply of workspaceChatFixtureReplies(
					message,
					workspaceId,
					viewerId,
				))
					// A pin reaches everyone who has the chat open.
					for (const to of reply.type === "chat_pins" &&
					message.type === "set_message_pin"
						? sockets.clients
						: [socket])
						to.send(JSON.stringify(reply));
			});
		});
	};
}
