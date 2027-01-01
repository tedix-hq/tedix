import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import * as z from "zod";
import { matchingChatSentence } from "@tedix/api-contract/utils/markdown-plain-text";
import { searchWords } from "@tedix/api-contract/utils/search-words";
import type {
	WorkspaceChatClientMessage,
	WorkspaceChatServerMessage,
} from "../src/lib/workspace-chat-protocol";
import { parseWorkspaceChatPath } from "../src/lib/workspace-chat-path";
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

/** Replay saved sample messages without starting a model run. */
export function workspaceChatFixtureReplies(
	message: WorkspaceChatClientMessage,
	workspaceId: string,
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
					viewerId: "dev-operator",
				},
				...(sample && sample.conversation.id === message.conversationId
					? sample.events.filter((event) => event.seq > (message.cursor ?? 0))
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
		sockets.handleUpgrade(request, stream, head, (socket) => {
			socket.on("error", () => socket.terminate());
			socket.on("message", (data) => {
				const message = JSON.parse(String(data)) as WorkspaceChatClientMessage;
				for (const reply of workspaceChatFixtureReplies(message, workspaceId))
					socket.send(JSON.stringify(reply));
			});
		});
	};
}
