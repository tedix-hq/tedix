import type { createWorkspaceApprovals } from "./workspace-approvals";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";
import type { createWorkspaceActivity } from "./workspace-activity";
import { type TurnRow, respondingTediId } from "./workspace-chat-rows";
import type { createWorkspacePersonChats } from "./workspace-person-chats";
import {
	WorkspaceChatActionSchema,
	type WorkspaceChatAction,
} from "@tedix/api-contract/schemas/workspace-chat-actions";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import { matchingChatSentence } from "@tedix/api-contract/utils/markdown-plain-text";
import { RpcTarget } from "cloudflare:workers";
import { withWorkspaceCoreStore } from "./core-store";
import {
	type ApprovalMode,
	capApprovalMode,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import { CommandRules } from "./command-rules";
import {
	GuestBrowserViewSchema,
	type GuestBrowserView,
	type GuestBrowserViewer,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { type SqlEventLedger, sumUsageTotals } from "./event-ledger";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import {
	assertWorkspaceGuestTedi,
	type WorkspaceAccess,
	type WorkspaceSession,
	workspaceSessionAccess,
	workspaceSessionAllowed,
} from "./session-access";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import { handleMcpRequest } from "./mcp";
import type { WorkspaceStorage } from "./runtime";
import type {
	ClientFrame,
	ConversationSummary,
	WaitingApproval,
	UsageTotals,
	BrowserViewFrame,
	WireControlFrame,
	WireEvent,
} from "./wire";
import type { WorkspaceDO } from "./do";
import type { WorkspaceModelChoice } from "./model-catalog";

/** Client frame types a diagnostic line may name; anything else is "unknown". */
const FRAME_TYPES = new Set([
	"subscribe",
	"send_turn",
	"decide_approval",
	"decide_approvals",
	"cancel_turn",
	"change_queued_message",
	"track_work",
	"rename_conversation",
	"archive_conversation",
	"delete_conversation",
	"read_ledger",
	"read_staged",
	"set_approval_mode",
	"remove_command_rule",
	"ping",
]);

/** What a chat frame did not do, as the start of one sentence. */
function frameWhat(type: string | undefined) {
	if (type === "remove_command_rule") return "The command rule was not removed";
	if (type === "track_work") return "The Work Item could not be tracked";
	if (type === "change_queued_message")
		return "The queued message was not changed";
	return type === "send_turn"
		? "Your message was not sent"
		: type === "decide_approval" || type === "decide_approvals"
			? "Your decision was not recorded"
			: type === "cancel_turn"
				? "The reply was not stopped"
				: type === "set_approval_mode"
					? "Your approval mode was not saved"
					: type === "rename_conversation" ||
						  type === "archive_conversation" ||
						  type === "delete_conversation"
						? "The conversation was not changed"
						: "This chat could not be opened";
}

/** What a refused chat frame did not do and why, in one sentence. */
function refusedFrameText(type: string | undefined, mayView: boolean) {
	return mayView
		? `${frameWhat(type)}: you can view this workspace but not change it. Someone who can edit it can give you edit access.`
		: `${frameWhat(type)}: you no longer have access to this workspace.`;
}

/** A frame not carried out because Tedix could not check access just now. */
function busyFrameText(type: string | undefined) {
	return `${frameWhat(type)}: Tedix is busy right now. Try again in a moment.`;
}

interface WorkspaceSocketHost {
	readonly diagnostics: (
		more?: () => Partial<WorkspaceLogFields>,
	) => Partial<WorkspaceLogFields>;
	readonly renameConversation: WorkspaceDO["renameConversation"];
	readonly pinConversation: (
		scope: WorkspaceScope,
		{
			conversationId,
			pinned,
		}: {
			conversationId: string;
			pinned: boolean;
		},
	) => void;
	readonly archiveConversation: WorkspaceDO["archiveConversation"];
	readonly deleteConversation: WorkspaceDO["deleteConversation"];
	readonly activity: Pick<
		ReturnType<typeof createWorkspaceActivity>,
		"serializeActivity"
	>;
	readonly personChats: Pick<
		ReturnType<typeof createWorkspacePersonChats>,
		"flushPersonChats" | "markPersonChats" | "flushPersonChatsSoon"
	>;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly bindScope: (scope: WorkspaceScope) => void;
	readonly store: WorkspaceStorage;
	readonly sendTurn: WorkspaceDO["sendTurn"];
	readonly awaitTurn: WorkspaceDO["awaitTurn"];
	readonly readChangeRecords: WorkspaceDO["readChangeRecords"];
	readonly readEvents: WorkspaceDO["readEvents"];
	readonly conversationRecipientTurn: (
		conversationId: string,
	) => TurnRow | undefined;
	readonly approvals: Pick<
		ReturnType<typeof createWorkspaceApprovals>,
		"approveAllLike"
	>;
	readonly decideApprovals: WorkspaceDO["decideApprovals"];
	readonly sendCommandRules: (ws: WebSocket, userId: string) => void;
	readonly trackWork: (
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "track_work" }>,
		userId: string,
	) => Promise<void>;
	readonly cancelTurn: WorkspaceDO["cancelTurn"];
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"changeQueuedMessage"
	>;
	readonly runningTurnIn: (conversationId: string) => TurnRow | undefined;
	readonly scheduleAlarm: (due: number) => Promise<void>;
	readonly projection: Pick<
		ReturnType<typeof createWorkspaceOutputProjection>,
		"readStagedOutput"
	>;
	readonly events: Pick<
		SqlEventLedger,
		"historyPage" | "latestSeq" | "usageByConversation" | "replayPage"
	>;
	readonly withTurnAuthors: (event: WireEvent) => WireEvent;
	readonly setApprovalMode: WorkspaceDO["setApprovalMode"];
	readonly approvalDefaults: (
		scope: WorkspaceScope,
		userId: string,
	) => Promise<{ mode: ApprovalMode; highest: ApprovalMode }>;
	readonly localChatModels: (
		scope: WorkspaceScope,
		userId: string,
	) => Promise<WorkspaceModelChoice[]>;
	readonly refreshModelCatalog: (organizationId: string) => Promise<void>;
	readonly listConversations: (
		usage: Map<string, UsageTotals>,
		archived?: boolean,
	) => ConversationSummary[];
	readonly waitingApprovals: () => WaitingApproval[];
	readonly configuredModels: () => WorkspaceModelChoice[];
	readonly pickedApprovalMode: (
		conversationId: string,
		userId: string,
	) => ApprovalMode | undefined;
	readonly onlyOpenableBy: (
		scope: WorkspaceScope,
		userId: string,
	) => Promise<boolean>;
	readonly deciding: Pick<Map<string, Promise<void>>, "has">;
	readonly turn: (turnId: string) => TurnRow | undefined;
}

export function createWorkspaceSocket(host: WorkspaceSocketHost) {
	/** Live preview links are sender-only and never enter the event ledger. */
	const browserViews = new Map<
		string,
		{
			callId: string;
			senderId: string;
			isActive: () => boolean;
			frame: BrowserViewFrame;
		}
	>();

	function closeDenied(ws: WebSocket, where: string) {
		workspaceLog.warn("Workspace chat socket closed by its object", {
			event: "workspace.socket_denied",
			where,
			reason: "access_denied",
			closeCode: 1008,
			...host.diagnostics(),
		});
		ws.close(1008, "Workspace access denied");
	}

	/**
	 * The access read failed, not the person's access: close with "try again
	 * later" and no error, so the chat reconnects by itself and replays.
	 */
	function closeRetry(ws: WebSocket, where: string) {
		workspaceLog.warn("Workspace chat socket closed to retry", {
			event: "workspace.socket_retry",
			where,
			closeCode: 1013,
			...host.diagnostics(),
		});
		ws.close(1013, "Try again later");
	}

	/** Closes a socket the check did not allow, for the reason it gave. */
	function closeNotAllowed(
		ws: WebSocket,
		access: WorkspaceAccess,
		where: string,
	) {
		if (access === "unknown") closeRetry(ws, where);
		else closeDenied(ws, where);
	}

	// ----------------------------------------------------------------- HTTP
	async function changeChatConversation(
		scope: WorkspaceScope,
		action: WorkspaceChatAction,
	): Promise<Response> {
		try {
			switch (action.type) {
				case "rename":
					host.renameConversation(scope, action);
					break;
				case "pin":
					host.pinConversation(scope, action);
					break;
				case "archive":
					host.archiveConversation(scope, action);
					break;
				case "delete":
					host.deleteConversation(scope, action.conversationId);
					break;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (
				message === "Unknown conversation" ||
				message === "This conversation is being moved" ||
				message === "Stop the reply before you delete this conversation"
			) {
				return new Response(message, { status: 409 });
			}
			throw error;
		}
		// Let the recent-chats read see the change after this response. Failed
		// index writes stay queued in the workspace's existing retry path.
		await host.activity.serializeActivity(() =>
			host.personChats.flushPersonChats(),
		);
		return new Response(null, { status: 204 });
	}

	async function fetch(request: Request): Promise<Response> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			const url = new URL(request.url);
			const scope = scopeFromHeaders(request);
			const changeChat = url.pathname.endsWith("/chat-actions");
			if (
				changeChat ||
				url.pathname.endsWith("/subscribe") ||
				url.pathname.endsWith("/search")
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
					const action = WorkspaceChatActionSchema.safeParse(data);
					if (!action.success)
						return new Response("Invalid conversation action", { status: 400 });
					const access = await workspaceSessionAccess(host.env, session, true);
					if (access === "unknown")
						return new Response(busyFrameText(undefined), { status: 503 });
					if (access === "denied")
						return new Response("Workspace access denied", { status: 403 });
					return changeChatConversation(scope, action.data);
				}
				const accessStartedAt = Date.now();
				const access = await workspaceSessionAccess(host.env, session);
				const accessMs = Date.now() - accessStartedAt;
				if (access === "unknown")
					return new Response(busyFrameText(undefined), { status: 503 });
				if (access === "denied")
					return new Response("Workspace access denied", { status: 403 });
				if (url.pathname.endsWith("/search")) {
					host.bindScope(scope);
					const search = url.searchParams.get("search")?.trim();
					if (!search || search.length > 200)
						return new Response("Invalid search", { status: 400 });
					const matches = host.store.exec<{
						id: string;
						title: string | null;
						updatedAt: string;
						pinnedAt: string | null;
						body: string;
					}>(
						`
                    WITH visible AS (
                      SELECT e.conversation_id, e.seq, coalesce(json_extract(e.body,'$.displayText'),json_extract(e.body,'$.text')) AS body
                      FROM events e WHERE e.type IN ('turn.started','message.read','assistant.done')
                    )
                    SELECT c.id,c.title,c.updated_at AS updatedAt,c.pinned_at AS pinnedAt,v.body,max(v.seq) AS latest
                    FROM visible v JOIN conversations c ON c.id=v.conversation_id
                    WHERE c.archived_at IS NULL AND instr(lower(v.body),lower(?)) > 0
                      AND (SELECT actor_kind FROM turns WHERE conversation_id=c.id ORDER BY started_at LIMIT 1)='user'
                    GROUP BY c.id ORDER BY c.updated_at DESC LIMIT 100
                `,
						search,
					);
					return Response.json(
						matches.map(({ id, title, updatedAt, pinnedAt, body }) => ({
							id,
							title,
							updatedAt,
							pinnedAt,
							match: matchingChatSentence(body, search),
						})),
						{ headers: { "Cache-Control": "private, no-store" } },
					);
				}
				if (request.headers.get("Upgrade") !== "websocket")
					return new Response("Expected WebSocket", { status: 426 });
				const pair = new WebSocketPair();
				const [client, server] = [pair[0], pair[1]];
				host.ctx.acceptWebSocket(server);
				// Keep the verified principal, never its credentials or a cached role.
				server.serializeAttachment({ ...session, conversationId: null });
				const cursor = Number(url.searchParams.get("after") ?? "");
				if (Number.isFinite(cursor) && url.searchParams.has("after")) {
					try {
						await subscribe(
							server,
							session,
							url.searchParams.get("conversation"),
							cursor,
							accessMs,
						);
					} catch (error) {
						// The socket is accepted: say what failed instead of dropping it.
						workspaceLog.warn("Workspace chat frame failed", {
							event: "workspace.frame_failed",
							frameType: "subscribe",
							where: "upgrade",
							error,
							...host.diagnostics(),
						});
						control(server, {
							type: "error",
							code: "replay_failed",
							message:
								"This chat's history could not be loaded. Reload the page; if it keeps happening, tell your workspace owner.",
						});
					}
				}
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
							return result;
						},
						readChangeRecords: async (query) => {
							await authorize();
							return host.readChangeRecords(scope, query);
						},
						readEvents: async (input) => {
							await authorize();
							return host.readEvents(scope, input);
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
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (typeof message !== "string") return;
			let frame: ClientFrame | null = null;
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
			const attachment = ws.deserializeAttachment() as WorkspaceSession & {
				conversationId: string | null;
			};
			const write =
				frame?.type !== "subscribe" &&
				frame?.type !== "read_ledger" &&
				frame?.type !== "read_staged" &&
				frame?.type !== "ping";
			const accessStartedAt = Date.now();
			const access = await workspaceSessionAccess(host.env, attachment, write);
			const accessMs = Date.now() - accessStartedAt;
			if (access === "unknown" && !write) return closeRetry(ws, "frame");
			const sendReceipt =
				frame?.type === "send_turn" && typeof frame.clientTurnId === "string"
					? { clientTurnId: frame.clientTurnId }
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
				switch (frame?.type) {
					case "subscribe":
						await subscribe(
							ws,
							attachment,
							frame.conversationId,
							frame.cursor ?? null,
							accessMs,
						);
						return;
					case "send_turn": {
						const inheritRecipient =
							!frame.tediId &&
							frame.answerer !== "agent" &&
							typeof frame.fromAppId !== "string";
						const recipient =
							inheritRecipient && frame.conversationId
								? host.conversationRecipientTurn(frame.conversationId)
								: undefined;
						const tediId =
							frame.tediId ?? (recipient ? respondingTediId(recipient) : null);
						await assertWorkspaceGuestTedi(
							host.env,
							attachment,
							tediId ?? undefined,
						);
						const started = await host.sendTurn(scope, {
							turnId: frame.clientTurnId,
							...(typeof frame.retryOfTurnId === "string"
								? { retryOfTurnId: frame.retryOfTurnId }
								: {}),
							...(typeof frame.continueOfTurnId === "string"
								? { continueOfTurnId: frame.continueOfTurnId }
								: {}),
							conversationId: frame.conversationId,
							actorId: attachment.actorId,
							actorKind: "user",
							text: frame.text,
							modelId: frame.modelId,
							attachments: frame.attachments,
							focus: frame.focus,
							...(tediId ? { tediId } : {}),
							...(inheritRecipient && !recipient ? { defaultTedi: true } : {}),
							...(typeof frame.fromAppId === "string" &&
							/^[0-9a-f-]{36}$/i.test(frame.fromAppId)
								? { fromAppId: frame.fromAppId }
								: {}),
						});
						control(ws, {
							type: "turn.accepted",
							clientTurnId: frame.clientTurnId,
							turnId: started.turnId,
							conversationId: started.conversationId,
						});
						return;
					}
					case "decide_approval":
					case "decide_approvals": {
						const alwaysAllow =
							frame.type === "decide_approval" && frame.alwaysAllow === true;
						if (
							alwaysAllow &&
							(frame.type !== "decide_approval" ||
								attachment.actorKind !== "user" ||
								attachment.scopes !== null ||
								frame.decision !== "approve" ||
								frame.likeThis)
						)
							throw new Error(
								"Choose Always allow on the command card in the app.",
							);
						const approvalIds =
							frame.type === "decide_approval"
								? [
										frame.approvalId,
										...(frame.likeThis && frame.decision === "approve"
											? host.approvals.approveAllLike(
													frame.approvalId,
													attachment.actorId,
												)
											: []),
									]
								: frame.approvalIds;
						const results = await host.decideApprovals(scope, {
							approvalIds,
							decision: frame.decision,
							by: attachment.actorId,
							...(alwaysAllow ? { alwaysAllow: true as const } : {}),
							...(frame.type === "decide_approval" && frame.note
								? { note: frame.note }
								: {}),
						});
						// Tell the person who decided how far it got: what their own
						// decision changed, and where and why it stopped.
						const at = results.findIndex((result) => result.stopped);
						const stop = results[at]?.stopped;
						if (alwaysAllow) host.sendCommandRules(ws, attachment.actorId);
						control(ws, {
							type: "approvals.decided",
							...(frame.runId ? { runId: frame.runId } : {}),
							decision: frame.decision,
							total: results.length,
							done: results.filter(
								(result) =>
									!result.alreadyDecided && !result.left && !result.stopped,
							).length,
							alreadyDecided: results.filter((result) => result.alreadyDecided)
								.length,
							...(stop
								? { stopped: { approvalId: approvalIds[at]!, ...stop } }
								: {}),
						});
						return;
					}
					case "track_work":
						await host.trackWork(scope, frame, attachment.actorId);
						return;
					case "cancel_turn":
						await host.cancelTurn(
							scope,
							frame.turnId,
							typeof frame.replyThroughSeq === "number" &&
								Number.isSafeInteger(frame.replyThroughSeq) &&
								frame.replyThroughSeq >= 0
								? frame.replyThroughSeq
								: undefined,
						);
						return;
					case "change_queued_message":
						if (
							host.queue.changeQueuedMessage(attachment, frame) &&
							!host.runningTurnIn(frame.conversationId)
						)
							await host.scheduleAlarm(Date.now());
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
					case "delete_conversation":
						host.deleteConversation(scope, frame.conversationId);
						return;
					case "read_staged":
						await host.projection.readStagedOutput(ws, attachment, frame);
						return;
					case "read_ledger": {
						host.bindScope(scope);
						const page = host.events.historyPage(
							frame.conversationId,
							frame.before,
							frame.limit ?? 500,
						);
						control(ws, {
							type: "ledger.page",
							conversationId: frame.conversationId,
							events: page.events.map((event) => host.withTurnAuthors(event)),
							hasMore: page.more,
						});
						return;
					}
					case "remove_command_rule":
						if (attachment.actorKind !== "user" || attachment.scopes !== null)
							throw new Error("Remove saved command rules in the app.");
						if (typeof frame.ruleId !== "string")
							throw new Error("Name a saved command rule.");
						new CommandRules(host.store).remove(
							attachment.actorId,
							frame.ruleId,
						);
						host.sendCommandRules(ws, attachment.actorId);
						return;
					case "set_approval_mode":
						if (attachment.actorKind !== "user")
							throw new Error("Choose an approval mode in the app.");
						control(ws, {
							type: "approval_mode",
							conversationId: frame.conversationId,
							...(await host.setApprovalMode(scope, {
								conversationId: frame.conversationId,
								userId: attachment.actorId,
								mode: frame.mode,
							})),
						});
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
				workspaceLog.warn("Workspace chat frame failed", {
					event: "workspace.frame_failed",
					frameType,
					error,
					...host.diagnostics(),
				});
				control(ws, {
					type: "error",
					code:
						frame?.type === "change_queued_message"
							? "queued_message_change_failed"
							: "failed",
					message: error instanceof Error ? error.message : String(error),
					...(frame && "clientTurnId" in frame
						? { clientTurnId: frame.clientTurnId }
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
			error,
			...host.diagnostics(),
		});
	}

	/**
	 * Answer a subscribe with one bounded page of the ledger. A socket with a
	 * cursor gets the events after it, oldest first, and `replay.more` while
	 * events remain; it asks again from that cursor. A socket without a cursor
	 * has folded nothing: it gets the newest page of its conversation and pages
	 * backwards with `read_ledger`, and one that follows no conversation needs
	 * no replay at all. Both callers have checked current access in this
	 * invocation, before passing the authenticated session here.
	 */
	async function subscribe(
		ws: WebSocket,
		session: WorkspaceSession,
		conversationId: string | null,
		cursor: number | null,
		accessMs: number,
	) {
		const startedAt = Date.now();
		const { scope } = session;
		host.bindScope(scope);
		ws.serializeAttachment({ ...session, conversationId });
		const viewerId = session.actorKind === "user" ? session.actorId : null;
		// Read before the cursor below, so nothing lands in between.
		const [approvalDefaults, localModels] = await Promise.all([
			viewerId && conversationId
				? host.approvalDefaults(scope, viewerId).catch(() => null)
				: null,
			viewerId ? host.localChatModels(scope, viewerId) : [],
			host.refreshModelCatalog(scope.organizationId),
		]);
		const latest = host.events.latestSeq();
		const usage = host.events.usageByConversation();
		const workspaceUsage = sumUsageTotals(usage.values());
		control(ws, {
			type: "hello",
			cursor: latest,
			serverTime: new Date().toISOString(),
			conversations: host.listConversations(usage),
			archived: host.listConversations(usage, true),
			waiting: host.waitingApprovals(),
			models: [...host.configuredModels(), ...localModels],
			...(workspaceUsage ? { usage: workspaceUsage } : {}),
			...(approvalDefaults && viewerId && conversationId
				? {
						approvalMode: {
							conversationId,
							mode: capApprovalMode(
								host.pickedApprovalMode(conversationId, viewerId) ??
									approvalDefaults.mode,
								approvalDefaults.highest,
							),
							highest: approvalDefaults.highest,
						},
					}
				: {}),
			...(viewerId && session.scopes === null
				? { commandRules: new CommandRules(host.store).list(viewerId) }
				: {}),
			...(viewerId ? { viewerId } : {}),
		});
		const helloMs = Date.now() - startedAt + accessMs;
		const page =
			cursor !== null
				? host.events.replayPage(cursor, conversationId)
				: conversationId
					? host.events.historyPage(conversationId, null, 1_000)
					: { events: [], more: false };
		let replayEvents = 0;
		let replayBytes = 0;
		// A cursor replay streams the events it owes one by one. The opening
		// history of a chat is one ledger.page frame, not up to 1,000 frames.
		const history = cursor === null && conversationId !== null;
		if (history) {
			const frame = JSON.stringify({
				type: "ledger.page",
				conversationId,
				events: page.events.map((event) => host.withTurnAuthors(event)),
				hasMore: page.more,
			} satisfies WireControlFrame);
			replayEvents = page.events.length;
			replayBytes = frame.length;
			ws.send(frame);
		} else {
			for (const event of page.events) {
				const frame = JSON.stringify(host.withTurnAuthors(event));
				replayEvents += 1;
				replayBytes += frame.length;
				ws.send(frame);
			}
		}
		const last = page.events.at(-1)?.seq;
		if (cursor !== null && page.more && last !== undefined) {
			control(ws, { type: "replay.more", cursor: last, conversationId });
		} else {
			control(ws, { type: "caught_up", cursor: latest, conversationId });
			const browser = conversationId && browserViews.get(conversationId);
			if (
				browser &&
				viewerId === browser.senderId &&
				(await host.onlyOpenableBy(scope, viewerId).catch(() => false)) &&
				browserViews.get(conversationId) === browser &&
				browser.isActive() &&
				browserSocketSession(ws, viewerId, conversationId)
			) {
				control(ws, browser.frame);
			}
		}
		workspaceLog.info("Workspace chat socket subscribed", {
			event: "workspace.subscribed",
			accessMs,
			helloMs,
			cursor: cursor ?? undefined,
			latestSeq: latest,
			replayEvents,
			replayBytes,
			replayMore: page.more,
			...host.diagnostics(),
		});
		// Refresh Home's chat list after sending the conversation's opening frames.
		if (viewerId) {
			host.personChats.markPersonChats([viewerId]);
			host.personChats.flushPersonChatsSoon();
		}
	}

	function control(ws: WebSocket, frame: WireControlFrame) {
		try {
			ws.send(JSON.stringify(frame));
		} catch {
			/* a closed socket is dropped by the runtime */
		}
	}

	function forgetBrowserView(conversationId: string, turnId: string) {
		if (browserViews.get(conversationId)?.frame.turnId === turnId)
			browserViews.delete(conversationId);
	}

	function browserSocketSession(
		ws: WebSocket,
		senderId: string,
		conversationId: string,
	) {
		const session = ws.deserializeAttachment() as
			| (WorkspaceSession & { conversationId?: string | null })
			| null;
		return session?.actorKind === "user" &&
			session.scopes === null &&
			session.actorId === senderId &&
			session.conversationId === conversationId
			? session
			: null;
	}

	function browserViewer(
		scope: WorkspaceScope,
		senderId: string,
		turnId: string,
		conversationId: string,
		approvalRequestId?: string,
	): GuestBrowserViewer {
		const callId = crypto.randomUUID();
		const isActive = () =>
			approvalRequestId
				? host.deciding.has(approvalRequestId)
				: host.turn(turnId)?.status === "running";
		const show = async (value: GuestBrowserView | null) => {
			const view =
				value === null ? null : GuestBrowserViewSchema.safeParse(value).data;
			if (view === undefined) return;
			if (view !== null) {
				if (!(await host.onlyOpenableBy(scope, senderId)) || !isActive())
					return;
			} else if (browserViews.get(conversationId)?.callId !== callId) {
				return;
			}
			const frame: BrowserViewFrame = {
				type: "browser.view",
				conversationId,
				turnId,
				view,
			};
			if (view === null) browserViews.delete(conversationId);
			else
				browserViews.set(conversationId, {
					callId,
					senderId,
					isActive,
					frame,
				});
			await Promise.all(
				host.ctx.getWebSockets().map(async (ws) => {
					const session = browserSocketSession(ws, senderId, conversationId);
					if (
						!session ||
						!(await workspaceSessionAllowed(host.env, session)) ||
						!browserSocketSession(ws, senderId, conversationId)
					)
						return;
					// Skip a frame replaced while we checked socket access.
					const current = browserViews.get(conversationId);
					if (view === null ? current !== undefined : current?.frame !== frame)
						return;
					if (view !== null && !isActive()) return;
					control(ws, frame);
				}),
			);
		};
		const publish = (view: GuestBrowserView | null) =>
			withWorkspaceCoreStore(host.env, host.ctx, () => show(view));
		return new (class extends RpcTarget {
			show(view: GuestBrowserView | null) {
				return publish(view);
			}
		})();
	}

	async function push(event: WireEvent) {
		const frame = JSON.stringify(event);
		for (const ws of host.ctx.getWebSockets()) {
			const attachment = ws.deserializeAttachment() as
				| (WorkspaceSession & { conversationId?: string | null })
				| null;
			const access = await workspaceSessionAccess(host.env, attachment);
			if (access !== "allowed") {
				// Closed either way: a socket that missed this event replays it
				// from its cursor when it reconnects.
				closeNotAllowed(ws, access, "push");
				continue;
			}
			// A request that waits for a person, and its decision, reach every
			// open chat: the workspace owes the answer, whichever chat asked.
			if (
				attachment?.conversationId &&
				attachment.conversationId !== event.conversationId &&
				!(
					(event.type === "approval.requested" ||
						event.type === "approval.decided") &&
					!event.automatic
				)
			)
				continue;
			try {
				ws.send(frame);
			} catch {
				/* a closed socket is dropped by the runtime */
			}
		}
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
		forgetBrowserView,
		browserSocketSession,
		browserViewer,
		push,
	};
}
