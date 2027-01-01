import { WorkspaceChatStateChangeSchema } from "@tedix/api-contract/schemas/workspace-chat-state";
import {
	WorkspaceChatActionSchema,
	WorkspaceCloudBrowserActionSchema,
} from "@tedix/api-contract/schemas/workspace-chat-actions";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import { trackWorkspaceWaitUntil, withWorkspaceCoreStore } from "./core-store";
import type { ActorKind, WorkspaceScope } from "./env";
import {
	assertWorkspaceGuestTedi,
	type WorkspaceSession,
	workspaceSessionAccess,
	workspaceSessionAllowed,
} from "./session-access";
import { turnFailureReason, shownRequestError } from "./turn-failure";
import { workspaceLog } from "./log";
import { handleMcpRequest } from "./mcp";
import type { ClientFrame } from "./wire-client-frames";
import {
	FRAME_TYPES,
	busyFrameText,
	control,
	refusedFrameText,
} from "./workspace-socket-frames";
import { createChatHandlers } from "./workspace-socket-handlers-chat";
import { exportWorkspaceChat } from "./workspace-chat-export";
import { createPinHandlers } from "./workspace-socket-handlers-pins";
import { createOutputHandlers } from "./workspace-socket-handlers-outputs";
import { OwnModelGoneError } from "./own-model-gone";
import { createPresenceHandlers } from "./workspace-socket-handlers-presence";
import type {
	WorkspaceSocketAttachment,
	WorkspaceSocketHost,
} from "./workspace-socket-host";
import {
	canReadPrivateMemoryChat,
	privateMemoryViewer,
	PRIVATE_MEMORY_CHAT,
} from "./workspace-private-memory";

const ChatHttpActionSchema = WorkspaceChatActionSchema.or(
	WorkspaceCloudBrowserActionSchema,
);

export function createWorkspaceSocket(host: WorkspaceSocketHost) {
	const chat = createChatHandlers(host);
	const outputs = createOutputHandlers(host);
	const pins = createPinHandlers(host);
	const presence = createPresenceHandlers(host, pins);
	const { closeDenied, closeRetry, subscribe } = presence;

	// ----------------------------------------------------------------- HTTP
	async function fetch(request: Request): Promise<Response> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			const url = new URL(request.url);
			const scope = scopeFromHeaders(request);
			const changeChat = url.pathname.endsWith("/chat-actions");
			const exportChat = url.pathname === "/internal/chat-export";
			if (
				exportChat ||
				changeChat ||
				url.pathname.endsWith("/subscribe") ||
				url.pathname.endsWith("/search") ||
				url.pathname.endsWith("/conversations")
			) {
				const session: WorkspaceSession = {
					scope,
					actorId: request.headers.get("X-Workspace-Actor-Id") ?? "",
					actorKind: "user",
					scopes: null,
				};
				if (changeChat) {
					if (request.method !== "POST")
						return new Response("Expected POST", { status: 405 });
					const data: unknown = await readTextCapped(request, 4096)
						.then((text): unknown => (text === null ? null : JSON.parse(text)))
						.catch(() => null);
					const action = ChatHttpActionSchema.safeParse(data);
					if (!action.success)
						return new Response("Invalid conversation action", { status: 400 });
					// A person's own snooze or unread mark needs no right to edit.
					const access = await workspaceSessionAccess(
						host.env,
						session,
						action.data.type !== "state",
					);
					if (access === "unknown")
						return new Response(busyFrameText(undefined), { status: 503 });
					if (access === "denied")
						return new Response("Workspace access denied", { status: 403 });
					if (
						!canReadPrivateMemoryChat(
							host.store,
							action.data.conversationId,
							session.actorId,
						)
					)
						return new Response(PRIVATE_MEMORY_CHAT, { status: 403 });
					return action.data.type === "cloud_browser"
						? chat.cloudBrowser(scope, session.actorId, action.data)
						: chat.changeChatConversation(scope, action.data, session.actorId);
				}
				const accessStartedAt = Date.now();
				const access = await workspaceSessionAccess(host.env, session);
				const accessMs = Date.now() - accessStartedAt;
				if (access === "unknown")
					return new Response(busyFrameText(undefined), { status: 503 });
				if (access === "denied")
					return new Response("Workspace access denied", { status: 403 });
				if (exportChat)
					return request.method === "GET"
						? exportWorkspaceChat(host, session, url.searchParams)
						: new Response("Expected GET", { status: 405 });
				if (url.pathname.endsWith("/search"))
					return chat.searchConversations(session, url);
				if (url.searchParams.has("messages"))
					return chat.messagePage(session, url);
				if (url.pathname.endsWith("/conversations"))
					return chat.olderConversations(scope, url, session.actorId);
				if (request.headers.get("Upgrade") !== "websocket")
					return new Response("Expected WebSocket", { status: 426 });
				const pair = new WebSocketPair();
				const [client, server] = [pair[0], pair[1]];
				host.ctx.acceptWebSocket(server);
				// Keep the verified principal, never its credentials or a cached role.
				server.serializeAttachment({ ...session, conversationId: null });
				// `?conversation=` opens the workspace's chat list and no chat.
				const conversationId = url.searchParams.get("conversation") || null;
				const cursor = Number(url.searchParams.get("after") ?? "");
				const open = async (
					opening: WorkspaceSession &
						Pick<WorkspaceSocketAttachment, "openedConversationId">,
					from: number | null,
				): Promise<void> => {
					try {
						await subscribe(server, opening, conversationId, from, accessMs);
					} catch (error) {
						// The socket is accepted: say what failed instead of dropping it.
						workspaceLog.warn("Workspace chat frame failed", {
							event: "workspace.frame_failed",
							frameType: "subscribe",
							where: "upgrade",
							reason: turnFailureReason(error),
							...host.diagnostics(),
						});
						control(server, {
							type: "error",
							code: "replay_failed",
							message:
								"This chat's history could not be loaded. Reload the page; if it keeps happening, tell your workspace owner.",
						});
					}
				};
				if (Number.isFinite(cursor) && url.searchParams.has("after"))
					await open(session, cursor);
				// The list, and the history of a newly opened chat, travel while the
				// socket opens, instead of one round trip later.
				else if (url.searchParams.has("conversation"))
					trackWorkspaceWaitUntil(
						host.ctx,
						open({ ...session, openedConversationId: conversationId }, null),
					);
				workspaceLog.info("Workspace chat socket accepted", {
					event: "workspace.socket_accepted",
					workspaceId: scope.workspaceId,
					durationMs: Date.now() - accessStartedAt,
					accessMs,
				});
				return new Response(null, { status: 101, webSocket: client });
			}
			if (url.pathname.endsWith("/mcp") && request.method === "POST") {
				const actorId =
					request.headers.get("X-Workspace-Actor-Id") ?? "anonymous";
				const actorKind = (request.headers.get("X-Workspace-Actor-Kind") ??
					"external_agent") as ActorKind;
				const session: WorkspaceSession = {
					scope,
					actorId,
					actorKind,
					scopes: (request.headers.get("X-Workspace-Scopes") ?? "")
						.split(/\s+/)
						.filter(Boolean),
				};
				const body = await request.json().catch(() => null);
				const authorize = async (write = false) => {
					if (!(await workspaceSessionAllowed(host.env, session, write)))
						throw new Error("Workspace access denied");
				};
				if (!(await workspaceSessionAllowed(host.env, session)))
					return new Response("Workspace access denied", { status: 403 });
				const reply = await handleMcpRequest(
					{
						sendTurn: async (input) => {
							await authorize(true);
							await assertWorkspaceGuestTedi(host.env, session, input.tediId);
							return host.sendTurn(scope, input);
						},
						awaitTurn: async (turnId, timeoutMs) => {
							await authorize();
							const result = await host.awaitTurn(scope, turnId, timeoutMs);
							await authorize();
							if (
								!canReadPrivateMemoryChat(
									host.store,
									result.conversationId,
									privateMemoryViewer(session),
								)
							)
								throw new Error(PRIVATE_MEMORY_CHAT);
							return result;
						},
						readChangeRecords: async (query) => {
							await authorize();
							return host.readChangeRecords(scope, query);
						},
						readEvents: async (input) => {
							await authorize();
							return host.visibleChatEvents(
								session,
								await host.readEvents(scope, input),
							);
						},
					},
					{ actorId, actorKind },
					body,
				);
				return Response.json(reply);
			}
			return new Response("Not found", { status: 404 });
		});
	}

	async function webSocketMessage(
		ws: WebSocket,
		message: string | ArrayBuffer,
	) {
		if (typeof message !== "string") return;
		let frame: ClientFrame | null;
		try {
			frame = JSON.parse(message) as ClientFrame;
		} catch {
			control(ws, {
				type: "error",
				code: "bad_frame",
				message: "Frames are JSON",
			});
			return;
		}
		let repeatsOpening = false;
		if (frame?.type === "subscribe") {
			const { openedConversationId, ...attachment } =
				ws.deserializeAttachment() as WorkspaceSocketAttachment;
			// Consume the opening marker before acquiring a store or checking access:
			// either wait can let a later subscribe pass this one.
			if (openedConversationId !== undefined) {
				ws.serializeAttachment(attachment);
				repeatsOpening =
					openedConversationId === frame.conversationId &&
					(frame.cursor ?? null) === null;
			}
		}

		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			const attachment =
				ws.deserializeAttachment() as WorkspaceSocketAttachment;
			const write =
				frame?.type !== "subscribe" &&
				frame?.type !== "read_ledger" &&
				frame?.type !== "read_staged" &&
				frame?.type !== "set_chat_state" &&
				frame?.type !== "ping";
			const accessStartedAt = Date.now();
			const access = await workspaceSessionAccess(host.env, attachment, write);
			const accessMs = Date.now() - accessStartedAt;
			if (access === "unknown" && !write) return closeRetry(ws, "frame");
			const sendReceipt =
				frame?.type === "send_turn" && typeof frame.clientTurnId === "string"
					? { clientTurnId: frame.clientTurnId }
					: frame && "requestId" in frame
						? { requestId: frame.requestId }
						: {};
			if (access === "unknown") {
				// Nothing was refused: the frame was not carried out, the socket stays.
				control(ws, {
					type: "error",
					code: "unavailable",
					message: busyFrameText(frame?.type),
					...sendReceipt,
				});
				return;
			}
			if (access === "denied") {
				const mayView =
					write && (await workspaceSessionAllowed(host.env, attachment));
				control(ws, {
					type: "error",
					code: "access_denied",
					message: refusedFrameText(frame?.type, mayView),
					...sendReceipt,
				});
				closeDenied(ws, "frame");
				return;
			}
			const { scope } = attachment;
			const frameType = FRAME_TYPES.has(String(frame?.type))
				? String(frame?.type)
				: "unknown";
			// Written before the work, so a reset names the frame it was handling.
			if (frameType !== "ping")
				workspaceLog.info("Workspace chat frame received", {
					event: "workspace.frame",
					frameType,
					...host.diagnostics(),
				});
			try {
				if (
					frame &&
					"conversationId" in frame &&
					!canReadPrivateMemoryChat(
						host.store,
						frame.conversationId,
						privateMemoryViewer(attachment),
					)
				)
					throw new Error(PRIVATE_MEMORY_CHAT);
				switch (frame?.type) {
					case "subscribe": {
						if (repeatsOpening) return;
						await subscribe(
							ws,
							attachment,
							frame.conversationId,
							frame.cursor ?? null,
							accessMs,
						);
						return;
					}
					case "send_turn":
						await chat.sendTurn(ws, attachment, frame);
						return;
					case "decide_approval":
					case "decide_approvals":
						await chat.decideApprovals(ws, attachment, frame);
						return;
					case "track_work":
						await host.trackWork(scope, frame, attachment.actorId);
						return;
					case "select_investigation_offer":
						await host.selectInvestigationOffer(
							scope,
							frame,
							attachment.actorId,
						);
						return;
					case "cancel_turn":
						await chat.cancelTurn(scope, frame);
						return;
					case "change_queued_message":
						await chat.changeQueuedMessage(attachment, frame);
						return;
					case "rename_conversation":
						host.renameConversation(scope, {
							conversationId: frame.conversationId,
							title: frame.title,
						});
						return;
					case "archive_conversation":
						host.archiveConversation(scope, {
							conversationId: frame.conversationId,
							archived: frame.archived === true,
						});
						return;
					case "set_chat_state": {
						const change = WorkspaceChatStateChangeSchema.safeParse(
							frame.change,
						);
						if (
							!change.success ||
							attachment.actorKind !== "user" ||
							attachment.scopes !== null
						)
							throw new Error("Change your own chats in the app.");
						host.setConversationState(scope, attachment.actorId, {
							conversationId: String(frame.conversationId),
							change: change.data,
						});
						return;
					}
					case "set_message_pin":
						await pins.setMessagePin(attachment, frame);
						return;
					case "delete_conversation":
						host.deleteConversation(scope, frame.conversationId);
						return;
					case "rewind_conversation":
					case "fork_conversation":
						chat.changeHistory(ws, attachment, frame);
						// A rewind takes the removed messages' pins with them.
						if (frame.type === "rewind_conversation")
							await pins.broadcastPins(frame.conversationId);
						return;
					case "fork_chat":
						control(ws, {
							type: "history.changed",
							requestId: frame.requestId,
							conversationId: host.forkChat(frame.conversationId),
						});
						return;
					case "read_staged":
						await outputs.readStaged(ws, attachment, frame);
						return;
					case "read_ledger":
						await outputs.readLedger(ws, attachment, frame);
						return;
					case "remove_command_rule":
						chat.removeCommandRule(ws, attachment, frame);
						return;
					case "set_approval_mode":
						await chat.setApprovalMode(ws, attachment, frame);
						return;
					case "ping":
						control(ws, { type: "pong" });
						return;
					default:
						control(ws, {
							type: "error",
							code: "unknown_frame",
							message: "Unknown frame type",
						});
				}
			} catch (error) {
				const ownModelGone = error instanceof OwnModelGoneError;
				workspaceLog.warn("Workspace chat frame failed", {
					event: "workspace.frame_failed",
					frameType,
					reason: turnFailureReason(error),
					...host.diagnostics(),
				});
				control(ws, {
					type: "error",
					code:
						frame?.type === "change_queued_message"
							? "queued_message_change_failed"
							: "failed",
					message: shownRequestError(error),
					...(ownModelGone ? { models: error.offered } : {}),
					...(frame && "clientTurnId" in frame
						? { clientTurnId: frame.clientTurnId }
						: {}),
					...(frame && "requestId" in frame
						? { requestId: frame.requestId }
						: {}),
				});
			}
		});
	}

	async function webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		wasClean: boolean,
	) {
		workspaceLog.info("Workspace chat socket closed", {
			event: "workspace.socket_closed",
			closeCode: code,
			wasClean,
			...host.diagnostics(),
		});
		ws.close();
	}

	async function webSocketError(_ws: WebSocket, error: unknown) {
		workspaceLog.warn("Workspace chat socket failed", {
			event: "workspace.socket_error",
			reason:
				error instanceof TypeError
					? "TypeError"
					: error instanceof RangeError
						? "RangeError"
						: error instanceof Error
							? "Error"
							: "unknown",
			...host.diagnostics(),
		});
	}

	function scopeFromHeaders(request: Request): WorkspaceScope {
		const organizationId = request.headers.get("X-Workspace-Org");
		const workspaceId = request.headers.get("X-Workspace-Id");
		if (!organizationId || !workspaceId)
			throw new Error(
				"X-Workspace-Org and X-Workspace-Id headers are required",
			);
		const scope = { organizationId, workspaceId };
		host.bindScope(scope);
		return scope;
	}

	return {
		fetch,
		webSocketMessage,
		webSocketClose,
		webSocketError,
		control,
		messagePins: pins,
		forgetBrowserView: presence.forgetBrowserView,
		browserSocketSession: presence.browserSocketSession,
		browserViewer: presence.browserViewer,
		presentBrowser: presence.presentBrowser,
		push: presence.push,
	};
}
