import {
	type WorkspaceChatPinChange,
	WorkspaceChatPinChangeSchema,
} from "@tedix/api-contract/schemas/workspace-chat-pins";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { listChatPins, setChatPin } from "./chat-pins";
import type { WorkspaceSession } from "./session-access";
import { workspaceSessionAllowed } from "./session-access";
import type { ClientFrame } from "./wire-client-frames";
import {
	canReadPrivateMemoryChat,
	privateMemoryViewer,
} from "./workspace-private-memory";
import { control } from "./workspace-socket-frames";
import type {
	WorkspaceSocketAttachment,
	WorkspaceSocketHost,
} from "./workspace-socket-host";

export function createPinHandlers(host: WorkspaceSocketHost) {
	async function sendPins(
		ws: WebSocket,
		session: WorkspaceSession,
		conversationId: string,
	) {
		const pins = await list(session, conversationId);
		control(ws, { type: "chat_pins", conversationId, pins });
	}

	/** Every open tab of this chat gets the new list, if its person still may. */
	async function broadcastPins(conversationId: string) {
		await withCoreStore(host.env, () =>
			Promise.all(
				host.ctx.getWebSockets().map(async (ws) => {
					const session =
						ws.deserializeAttachment() as WorkspaceSocketAttachment | null;
					if (
						session?.conversationId !== conversationId ||
						!canReadPrivateMemoryChat(
							host.store,
							conversationId,
							privateMemoryViewer(session),
						) ||
						!(await workspaceSessionAllowed(host.env, session))
					)
						return;
					await sendPins(ws, session, conversationId);
				}),
			),
		);
	}

	async function setMessagePin(
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "set_message_pin" }>,
	) {
		if (attachment.actorKind !== "user" || attachment.scopes !== null)
			throw new Error("Pin messages in the app.");
		await change(
			attachment.actorId,
			String(frame.conversationId),
			WorkspaceChatPinChangeSchema.parse(frame.pin),
		);
	}

	function list(session: WorkspaceSession, conversationId: string) {
		return listChatPins(host.store, host.events, conversationId, (events) =>
			host.visibleChatEvents(session, events),
		);
	}

	async function change(
		userId: string,
		conversationId: string,
		pin: WorkspaceChatPinChange,
	) {
		setChatPin(host.store, host.events, userId, conversationId, pin);
		await broadcastPins(conversationId);
	}

	return { sendPins, broadcastPins, setMessagePin, list, change };
}
