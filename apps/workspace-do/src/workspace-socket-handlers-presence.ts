import { listChatStates } from "./chat-states";
import { RpcTarget } from "cloudflare:workers";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { withWorkspaceCoreStore } from "./core-store";
import {
	GuestBrowserViewSchema,
	type GuestBrowserView,
	type GuestBrowserViewer,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { CommandRules } from "./command-rules";
import { sumUsageTotals } from "./event-ledger";
import type { WorkspaceScope } from "./env";
import {
	type WorkspaceAccess,
	type WorkspaceSession,
	workspaceSessionAccess,
	workspaceSessionAllowed,
} from "./session-access";
import { workspaceLog } from "./log";
import type { BrowserViewFrame, WireControlFrame } from "./wire-control-frames";
import type { WireEvent } from "./wire-events";
import { control } from "./workspace-socket-frames";
import { type NextMessage, nextMessageKey } from "./workspace-next-message";
import type { createPinHandlers } from "./workspace-socket-handlers-pins";
import type { WorkspaceSocketHost } from "./workspace-socket-host";
import {
	canReadPrivateMemoryChat,
	privateMemoryViewer,
} from "./workspace-private-memory";

type HelloSettings = Pick<
	Extract<WireControlFrame, { type: "hello" }>,
	"models" | "approvalMode"
>;

export function createPresenceHandlers(
	host: WorkspaceSocketHost,
	pins: Pick<ReturnType<typeof createPinHandlers>, "sendPins">,
) {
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
		const viewer = privateMemoryViewer(session);
		const mayOpen = (id: string) =>
			canReadPrivateMemoryChat(host.store, id, viewer);
		if (conversationId && !mayOpen(conversationId))
			return closeDenied(ws, "subscribe");
		ws.serializeAttachment({ ...session, conversationId });
		const viewerId = session.actorKind === "user" ? session.actorId : null;
		const latest = host.events.latestSeq();
		const sendHello = (settings: HelloSettings) => {
			const usage = host.events.usageByConversation();
			const workspaceUsage = sumUsageTotals(usage.values());
			const conversations = host
				.listConversations(usage)
				.filter(({ id }) => mayOpen(id));
			const archived = host
				.listConversations(usage, true)
				.filter(({ id }) => mayOpen(id));
			// The open chat may be past those pages; without its row the tab
			// would name it after the next message sent in it.
			if (
				conversationId &&
				mayOpen(conversationId) &&
				![...conversations, ...archived].some(
					(row) => row.id === conversationId,
				)
			) {
				const [open] = host.listConversations(
					usage,
					false,
					undefined,
					1,
					conversationId,
				);
				if (open)
					(open.archivedAt ? archived : conversations).push({
						...open,
						olderThanPage: true,
					});
			}
			const conversationModel = conversationId
				? host.conversationModel(conversationId)
				: null;
			control(ws, {
				type: "hello",
				cursor: host.events.latestSeq(),
				serverTime: new Date().toISOString(),
				conversations,
				archived,
				waiting: host
					.waitingApprovals()
					.filter(({ conversationId }) => mayOpen(conversationId)),
				...(workspaceUsage ? { usage: workspaceUsage } : {}),
				...(conversationId && conversationModel
					? {
							conversationModel: {
								conversationId,
								...conversationModel,
							},
						}
					: {}),
				...(viewerId && session.scopes === null
					? {
							commandRules: new CommandRules(host.store).list(viewerId),
							chatStates: listChatStates(host.store, viewerId),
						}
					: {}),
				...(viewerId ? { viewerId } : {}),
				...settings,
			});
		};
		// The object already holds the chat, so it is shown before the models and
		// the approval mode are read from elsewhere.
		sendHello({});
		const helloMs = Date.now() - startedAt + accessMs;
		const page =
			cursor !== null
				? host.events.replayPage(cursor, conversationId)
				: conversationId
					? host.events.historyPage(conversationId, null, 1_000)
					: { events: [], more: false };
		const visibleEvents = await host.visibleChatEvents(session, page.events);
		let replayEvents = 0;
		let replayBytes = 0;
		// A cursor replay streams the events it owes one by one. The opening
		// history of a chat is one ledger.page frame, not up to 1,000 frames.
		const history = cursor === null && conversationId !== null;
		if (history) {
			const frame = JSON.stringify({
				type: "ledger.page",
				conversationId,
				events: visibleEvents.map((event) => host.withTurnAuthors(event)),
				hasMore: page.more,
			} satisfies WireControlFrame);
			replayEvents = visibleEvents.length;
			replayBytes = frame.length;
			ws.send(frame);
		} else {
			for (const event of visibleEvents) {
				const frame = JSON.stringify(host.withTurnAuthors(event));
				replayEvents += 1;
				replayBytes += frame.length;
				ws.send(frame);
			}
		}
		const last = page.events.at(-1)?.seq;
		const replayMore = cursor !== null && page.more && last !== undefined;
		if (replayMore) {
			control(ws, { type: "replay.more", cursor: last, conversationId });
		} else {
			if (conversationId) await pins.sendPins(ws, session, conversationId);
			control(ws, { type: "caught_up", cursor: latest, conversationId });
			const next =
				conversationId &&
				host.store.get<NextMessage>(nextMessageKey(conversationId));
			if (next && next.userId === viewerId && session.scopes === null)
				control(ws, {
					type: "next_message.suggested",
					conversationId: conversationId!,
					turnId: next.turnId,
					text: next.text,
				});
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
		// The chat asks again from that page's end; its last page reads these.
		if (replayMore) return;
		const [approvalDefaults, localModels] = await Promise.all([
			viewerId &&
			// A signed-in person sees the mode a new chat would start in.
			(conversationId || session.scopes === null)
				? host
						.approvalDefaults(scope, viewerId, conversationId)
						.catch(() => null)
				: null,
			viewerId ? host.localChatModels(scope, viewerId) : [],
			host.refreshModelCatalog(scope.organizationId),
		]);
		const current = ws.deserializeAttachment() as {
			conversationId?: string | null;
		} | null;
		// The person may have opened another chat on this socket meanwhile.
		if (current?.conversationId === conversationId)
			sendHello({
				models: [...host.configuredModels(), ...localModels],
				...(approvalDefaults
					? { approvalMode: { conversationId, ...approvalDefaults } }
					: {}),
			});
		if (conversationId && session.scopes === null)
			await host.reconcileConversationWork(scope, conversationId);
		// Refresh Home's chat list after sending the conversation's opening frames.
		if (viewerId) {
			host.personChats.markPersonChats([viewerId]);
			host.personChats.flushPersonChatsSoon();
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

	function presentBrowser(
		scope: WorkspaceScope,
		senderId: string,
		conversationId: string,
		revision: string,
		isActive: () => boolean,
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!isActive() || !(await host.onlyOpenableBy(scope, senderId)))
				return false;
			const sent = await Promise.all(
				host.ctx.getWebSockets().map(async (ws) => {
					const session = browserSocketSession(ws, senderId, conversationId);
					if (
						!session ||
						!(await workspaceSessionAllowed(host.env, session)) ||
						!browserSocketSession(ws, senderId, conversationId) ||
						!isActive()
					)
						return false;
					return control(ws, {
						type: "browser.presentation",
						conversationId,
						revision,
					});
				}),
			);
			return sent.some(Boolean);
		});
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
			present(revision: string) {
				return presentBrowser(
					scope,
					senderId,
					conversationId,
					revision,
					isActive,
				);
			}
		})();
	}

	/**
	 * Send events to the open chats, in order. Every push reads each viewer's
	 * current access first, once however many events and sockets it covers.
	 */
	async function push(events: readonly WireEvent[]) {
		const sockets = host.ctx.getWebSockets();
		if (!sockets.length) return;
		const accessOf = new Map<string, Promise<WorkspaceAccess>>();
		const readAccess = (session: WorkspaceSession | null) => {
			const key = JSON.stringify(
				session && [
					session.scope,
					session.actorId,
					session.actorKind,
					session.scopes,
				],
			);
			const read =
				accessOf.get(key) ?? workspaceSessionAccess(host.env, session);
			accessOf.set(key, read);
			return read;
		};
		// One client of its own: the scope that saved an event may close first.
		await withCoreStore(
			host.env,
			() => Promise.all(sockets.map((ws) => pushTo(ws, events, readAccess))),
			undefined,
			undefined,
			"workspace-do.push",
			true,
		).catch((error: unknown) => {
			workspaceLog.warn("Workspace push failed", {
				event: "workspace.push_failed",
				error,
				...host.diagnostics(),
			});
			// Every open chat reconnects and replays what it missed.
			for (const ws of sockets) closeRetry(ws, "push");
		});
	}

	async function pushTo(
		ws: WebSocket,
		events: readonly WireEvent[],
		readAccess: (session: WorkspaceSession | null) => Promise<WorkspaceAccess>,
	) {
		const attachment = ws.deserializeAttachment() as
			| (WorkspaceSession & { conversationId?: string | null })
			| null;
		const access = await readAccess(attachment);
		if (access !== "allowed") {
			// Closed either way: a socket that missed these events replays them
			// from its cursor when it reconnects.
			closeNotAllowed(ws, access, "push");
			return;
		}
		if (!attachment) return;
		// A request that waits for a person, and its decision, reach every
		// open chat: the workspace owes the answer, whichever chat asked.
		const followed = events.filter(
			(event) =>
				!attachment.conversationId ||
				attachment.conversationId === event.conversationId ||
				((event.type === "approval.requested" ||
					event.type === "approval.decided") &&
					!event.automatic),
		);
		if (!followed.length) return;
		const visible = await host.visibleChatEvents(attachment, followed);
		const current = ws.deserializeAttachment() as typeof attachment | null;
		if (
			current?.conversationId !== attachment.conversationId ||
			current?.actorId !== attachment.actorId
		)
			return;
		try {
			for (const event of visible) ws.send(JSON.stringify(event));
		} catch {
			/* a closed socket is dropped by the runtime */
		}
	}

	return {
		closeDenied,
		closeRetry,
		closeNotAllowed,
		subscribe,
		forgetBrowserView,
		browserSocketSession,
		browserViewer,
		presentBrowser,
		push,
	};
}
