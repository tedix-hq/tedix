import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type {
	WorkspaceChatClientMessage,
	WorkspaceChatServerMessage,
} from "../src/lib/workspace-chat-protocol";
import { parseWorkspaceChatPath } from "../src/lib/workspace-chat-path";

/** What the sample data answers: every workspace chat is empty and read-only. */
export function workspaceChatFixtureReplies(
	message: WorkspaceChatClientMessage,
): WorkspaceChatServerMessage[] {
	switch (message.type) {
		case "subscribe":
			return [
				{
					type: "hello",
					cursor: 0,
					serverTime: new Date().toISOString(),
					conversations: [],
					waiting: [],
				},
				{ type: "caught_up", conversationId: message.conversationId },
			];
		case "ping":
			return [{ type: "pong" }];
		default:
			return [
				{
					type: "error",
					code: "sample_data",
					message: "Sample data has no workspace chat replies.",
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
		if (!parseWorkspaceChatPath(pathname)) return;
		sockets.handleUpgrade(request, stream, head, (socket) => {
			socket.on("error", () => socket.terminate());
			socket.on("message", (data) => {
				const message = JSON.parse(String(data)) as WorkspaceChatClientMessage;
				for (const reply of workspaceChatFixtureReplies(message))
					socket.send(JSON.stringify(reply));
			});
		});
	};
}
