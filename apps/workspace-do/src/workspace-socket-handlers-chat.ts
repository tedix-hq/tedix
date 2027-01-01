import { respondingTediId } from "./workspace-chat-rows";
import type {
	WorkspaceChatAction,
	WorkspaceCloudBrowserAction,
	WorkspaceCloudBrowserStatus,
} from "@tedix/api-contract/schemas/workspace-chat-actions";
import { matchingChatSentence } from "@tedix/api-contract/utils/markdown-plain-text";
import {
	searchRecovery,
	searchWords,
} from "@tedix/api-contract/utils/search-words";
import { SearchCreationSchema } from "@tedix/api-contract/schemas/search-creation";
import type { WireEvent } from "./wire-events";
import { CommandRules } from "./command-rules";
import { isLocalWorkspaceHost, type WorkspaceScope } from "./env";
import { ApprovalModeSchema } from "@tedix/api-contract/schemas/workspace-agent-access";
import { ModelReasoningEffortSchema } from "@tedix/api-contract/schemas/model-catalog";
import {
	assertWorkspaceGuestTedi,
	type WorkspaceSession,
} from "./session-access";
import type { ClientFrame } from "./wire-client-frames";
import { ChatTitleError } from "./workspace-conversation-title";
import { control } from "./workspace-socket-frames";
import type {
	WorkspaceSocketAttachment,
	WorkspaceSocketHost,
} from "./workspace-socket-host";
import {
	canReadPrivateMemoryChat,
	privateMemoryViewer,
	PRIVATE_MEMORY_CHAT,
} from "./workspace-private-memory";

export function createChatHandlers(host: WorkspaceSocketHost) {
	async function changeChatConversation(
		scope: WorkspaceScope,
		action: WorkspaceChatAction,
		actorId: string,
	): Promise<Response> {
		try {
			switch (action.type) {
				case "rename":
					host.renameConversation(scope, action);
					break;
				case "regenerate_title":
					await host.regenerateTitle(scope, {
						conversationId: action.conversationId,
						userId: actorId,
					});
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
				case "state":
					host.setConversationState(scope, actorId, action);
					break;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (
				error instanceof ChatTitleError ||
				message === "Unknown conversation" ||
				message === "This conversation is being moved" ||
				message === "Stop the reply before you delete this conversation" ||
				message === "Choose a snooze time in the future"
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

	/** The authenticated chat endpoint is the only person-facing source of the Live View URL. */
	async function cloudBrowser(
		scope: WorkspaceScope,
		actorId: string,
		action: WorkspaceCloudBrowserAction,
	) {
		const reply = (result: WorkspaceCloudBrowserStatus, status = 200) =>
			Response.json(result, {
				status,
				headers: { "Cache-Control": "private, no-store" },
			});
		host.bindScope(scope);
		const recipient = host.conversationRecipientTurn(action.conversationId);
		if (
			!actorId ||
			recipient?.actor_id !== actorId ||
			recipient.actor_kind !== "user"
		)
			return reply(
				{
					state: "error",
					message: "Open a private chat with a tedi to use a cloud browser.",
				},
				403,
			);
		const guest = await host.guestTurn(scope, recipient.turn_id);
		if (
			!guest ||
			guest.scope.othersCanOpen ||
			guest.scope.senderUserId !== actorId
		)
			return reply(
				{
					state: "error",
					message:
						"Cloud browser control requires your private chat with a tedi.",
				},
				403,
			);
		try {
			const result = await guest.service.workspaceCloudBrowser?.(
				guest.scope,
				action.command,
			);
			if (result) return reply(result);
		} catch {
			// Provider errors can contain credential-bearing URLs. Return a fixed message.
		}
		return reply(
			{
				state: "error",
				message: "The cloud browser is temporarily unavailable.",
			},
			503,
		);
	}

	/** The list's next page after the rows a tab already shows. */
	function olderConversations(
		scope: WorkspaceScope,
		url: URL,
		viewer: string,
	): Response {
		host.bindScope(scope);
		// Which of these conversations still exist: a side chat whose parent is
		// gone is listed on its own.
		const asked = url.searchParams.get("exists");
		if (asked !== null) {
			const ids = asked.split(",");
			if (ids.length > 100 || ids.some((id) => !id || id.length > 48))
				return new Response("Invalid conversations", { status: 400 });
			const rows = host.store.exec<{ id: string }>(
				"SELECT id FROM conversations WHERE id IN (SELECT value FROM json_each(?))",
				JSON.stringify(ids),
			);
			return Response.json(
				rows
					.map((row) => row.id)
					.filter((id) => canReadPrivateMemoryChat(host.store, id, viewer)),
				{ headers: { "Cache-Control": "private, no-store" } },
			);
		}
		const parent = url.searchParams.get("sideChatParentId");
		if (parent) {
			const rows = host.store.exec<{ id: string; title: string | null }>(
				`SELECT c.id, c.title FROM conversations c
                 JOIN events e ON e.seq = (SELECT MIN(t.first_seq) FROM turns t WHERE t.conversation_id = c.id)
                 WHERE (? OR c.archived_at IS NULL) AND json_extract(e.body, '$.sideChatParentId') = ?
                 ORDER BY c.created_at, c.id`,
				// Deleting the parent takes the archived side chats too.
				url.searchParams.get("archived") === "1" ? 1 : 0,
				parent,
			);
			return Response.json(
				rows.filter(({ id }) =>
					canReadPrivateMemoryChat(host.store, id, viewer),
				),
				{
					headers: { "Cache-Control": "private, no-store" },
				},
			);
		}
		const at = url.searchParams.get("before");
		const id = url.searchParams.get("beforeId");
		if (!at || !id || at.length > 40 || id.length > 48)
			return new Response("Invalid page", { status: 400 });
		const rows = host.listConversations(
			new Map(),
			url.searchParams.get("archived") === "1",
			{ at, id, pinned: url.searchParams.get("pinned") === "1" },
			201,
		);
		return Response.json(
			{
				conversations: rows
					.slice(0, 200)
					.filter(({ id }) => canReadPrivateMemoryChat(host.store, id, viewer)),
				more: rows.length > 200,
			},
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	}

	/** One page of a chat, newest first, for a tab that saves the whole chat. */
	async function messagePage(
		session: WorkspaceSession,
		url: URL,
	): Promise<Response> {
		host.bindScope(session.scope);
		const conversationId = url.searchParams.get("messages");
		const before = Number(url.searchParams.get("before"));
		if (
			!conversationId ||
			conversationId.length > 48 ||
			!Number.isSafeInteger(before) ||
			before < 1
		)
			return new Response("Invalid page", { status: 400 });
		if (!canReadPrivateMemoryChat(host.store, conversationId, session.actorId))
			return new Response(PRIVATE_MEMORY_CHAT, { status: 403 });
		const page = host.events.historyPage(conversationId, before, 2_000);
		const visible = await host.visibleChatEvents(session, page.events);
		return Response.json(
			{
				events: visible.map((event) => host.withTurnAuthors(event)),
				// Taken before events are left out, so a page of those still moves on.
				next: page.more ? (page.events[0]?.seq ?? null) : null,
				viewerId: session.actorId,
			},
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	}

	async function searchConversations(
		session: WorkspaceSession,
		url: URL,
	): Promise<Response> {
		host.bindScope(session.scope);
		const search = url.searchParams.get("search")?.trim() ?? "";
		const tedi = url.searchParams.get("answerTedi");
		const creation = SearchCreationSchema.safeParse({
			maker: tedi === null ? undefined : { kind: "tedi", id: tedi },
			createdFrom: url.searchParams.get("createdFrom") ?? undefined,
			createdBefore: url.searchParams.get("createdBefore") ?? undefined,
		});
		if (!creation.success || search.length > 200)
			return new Response("Invalid search", { status: 400 });
		const words = searchWords(search);
		const { maker, createdFrom, createdBefore } = creation.data;
		const answersOnly = Boolean(maker || createdFrom || createdBefore);
		if (!words.length && (!answersOnly || search)) return Response.json([]);
		const phrase = words.join(" ");
		const { swaps, compound } = searchRecovery(search);
		const matches = host.store
			.exec<{
				id: string;
				title: string | null;
				updatedAt: string;
				pinnedAt: string | null;
				body: string;
				seq: number;
				at: string;
				turnId: string;
				newerSeq: number | null;
				newerAt: string | null;
				newerTurnId: string | null;
				newerBody: string | null;
			}>(
				`
                    WITH messages AS (
                      SELECT e.*, replace(replace(replace(replace(
                        lower(coalesce(json_extract(e.body,'$.displayText'),json_extract(e.body,'$.text'))),
                        'Ä','ä'),'Ö','ö'),'Ü','ü'),'ẞ','ß') AS text
                      FROM events e
                      WHERE e.turn_id IS NOT NULL
                        AND (e.type = 'assistant.done' OR (? = 0 AND e.type IN ('turn.started','message.read')))
                        AND (? IS NULL OR e.at >= ?) AND (? IS NULL OR e.at < ?)
                        AND (? IS NULL OR EXISTS (
                          SELECT 1 FROM turns t WHERE t.turn_id = e.turn_id
                            AND coalesce(t.tedi_id, CASE WHEN t.actor_kind = 'tedi' THEN t.actor_id END) = ?
                        ))
                    ), candidates AS (
                      SELECT m.*, instr(m.text, ?) > 0 AS exact
                      FROM messages m
                      WHERE m.text IS NOT NULL
                    ), ranked AS (
                      SELECT m.*, row_number() OVER (PARTITION BY m.conversation_id
                        ORDER BY m.exact DESC, m.seq DESC) AS rank
                      FROM candidates m
                      WHERE (m.exact OR (? <> '' AND instr(replace(m.text,' ',''), ?) > 0)
                        OR EXISTS (SELECT 1 FROM json_each(?) swap WHERE instr(m.text,swap.value) > 0))
                        AND (SELECT actor_kind FROM turns WHERE conversation_id=m.conversation_id ORDER BY started_at LIMIT 1)='user'
                    )
                    SELECT c.id,c.title,c.updated_at AS updatedAt,c.pinned_at AS pinnedAt,
                           m.seq,m.at,m.turn_id AS turnId,m.body,
                           n.seq AS newerSeq,n.at AS newerAt,n.turn_id AS newerTurnId,
                           n.body AS newerBody
                    FROM ranked m JOIN conversations c ON c.id=m.conversation_id
                    LEFT JOIN events n ON n.seq = (
                      SELECT e.seq FROM events e
                      WHERE e.conversation_id = m.conversation_id AND e.seq > m.seq
                        AND e.turn_id IS NOT NULL
                        AND e.type IN ('assistant.done','turn.started','message.read')
                        AND coalesce(json_extract(e.body,'$.displayText'),json_extract(e.body,'$.text')) <> ''
                      ORDER BY e.seq DESC LIMIT 1
                    )
                    WHERE c.archived_at IS NULL AND m.rank = 1
                    ORDER BY m.exact DESC,c.updated_at DESC LIMIT 100
			`,
				Number(answersOnly),
				createdFrom ?? null,
				createdFrom ?? null,
				createdBefore ?? null,
				createdBefore ?? null,
				maker?.id ?? null,
				maker?.id ?? null,
				phrase,
				compound,
				compound,
				JSON.stringify(swaps),
			)
			.filter(({ id }) =>
				canReadPrivateMemoryChat(host.store, id, privateMemoryViewer(session)),
			);
		const readable = await host.visibleChatEvents(
			session,
			matches.flatMap(
				({
					id,
					seq,
					at,
					turnId,
					body,
					newerSeq,
					newerAt,
					newerTurnId,
					newerBody,
				}) => [
					{
						...(JSON.parse(body) as WireEvent),
						conversationId: id,
						seq,
						at,
						turnId,
					},
					...(newerSeq !== null && newerAt && newerTurnId && newerBody
						? [
								{
									...(JSON.parse(newerBody) as WireEvent),
									conversationId: id,
									seq: newerSeq,
									at: newerAt,
									turnId: newerTurnId,
								},
							]
						: []),
				],
			),
		);
		const readableBySeq = new Map(readable.map((event) => [event.seq, event]));
		return Response.json(
			matches.flatMap(
				({
					id,
					title,
					updatedAt,
					pinnedAt,
					seq,
					turnId,
					at,
					newerSeq,
					newerTurnId,
				}) => {
					const event = readableBySeq.get(seq);
					if (!event || !("text" in event) || typeof event.text !== "string")
						return [];
					const text =
						"displayText" in event && typeof event.displayText === "string"
							? event.displayText
							: event.text;
					const match = matchingChatSentence(text, search);
					return match
						? [
								{
									id,
									title,
									updatedAt,
									pinnedAt,
									match,
									matchMessageId: turnId,
									matchCreatedAt: at,
									...(newerSeq !== null && readableBySeq.has(newerSeq)
										? { newerMessageId: newerTurnId }
										: {}),
								},
							]
						: [];
				},
			),
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	}

	async function sendTurn(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "send_turn" }>,
	) {
		const { scope } = attachment;
		const resumeWork = frame.resumeWorkItemId !== undefined;
		const reasoningEffort = ModelReasoningEffortSchema.optional().parse(
			frame.reasoningEffort,
		);
		const initialApprovalMode =
			attachment.actorKind === "user" &&
			attachment.scopes === null &&
			isLocalWorkspaceHost(host.env) &&
			!frame.conversationId &&
			!frame.fromAppId &&
			!resumeWork
				? ApprovalModeSchema.optional().parse(frame.initialApprovalMode)
				: undefined;
		if (
			resumeWork &&
			(attachment.actorKind !== "user" ||
				attachment.scopes !== null ||
				!frame.conversationId ||
				frame.conversationId !== attachment.conversationId ||
				typeof frame.resumeWorkItemId !== "string" ||
				frame.backgroundTask !== undefined ||
				frame.fromAppId !== undefined ||
				frame.retryOfTurnId !== undefined ||
				frame.continueOfTurnId !== undefined)
		)
			throw new Error("Resume a linked task from its own conversation.");
		if (
			frame.backgroundTask !== undefined &&
			(attachment.actorKind !== "user" ||
				attachment.scopes !== null ||
				frame.fromAppId !== undefined)
		)
			throw new Error(
				"Only a signed-in person can start a background task from chat",
			);
		const inheritRecipient =
			!resumeWork &&
			frame.backgroundTask === undefined &&
			!frame.tediId &&
			frame.answerer !== "agent" &&
			typeof frame.fromAppId !== "string";
		const recipient =
			inheritRecipient && frame.conversationId
				? host.conversationRecipientTurn(frame.conversationId)
				: undefined;
		const tediId = resumeWork
			? await host.linkedWorkRecipient(
					attachment,
					frame.conversationId!,
					frame.resumeWorkItemId!,
				)
			: (frame.tediId ?? (recipient ? respondingTediId(recipient) : null));
		await assertWorkspaceGuestTedi(host.env, attachment, tediId ?? undefined);
		const started = await host.sendTurn(scope, {
			turnId: frame.clientTurnId,
			...(typeof frame.resumeReadOfTurnId === "string" &&
			frame.resumeReadOfTurnId
				? { resumeReadOfTurnId: frame.resumeReadOfTurnId }
				: {}),
			...(attachment.actorKind === "user" &&
			attachment.scopes === null &&
			!frame.conversationId &&
			typeof frame.sideChatParentId === "string" &&
			/^(ws:|home:)[^\s]{1,240}$/.test(frame.sideChatParentId)
				? { sideChatParentId: frame.sideChatParentId }
				: {}),
			...(typeof frame.retryOfTurnId === "string"
				? { retryOfTurnId: frame.retryOfTurnId }
				: {}),
			...(typeof frame.continueOfTurnId === "string"
				? { continueOfTurnId: frame.continueOfTurnId }
				: {}),
			conversationId: frame.conversationId,
			...(initialApprovalMode ? { initialApprovalMode } : {}),
			...(!frame.conversationId && frame.withoutMemory === true
				? { withoutMemory: true as const }
				: {}),
			...(!frame.conversationId &&
			typeof frame.newConversationId === "string" &&
			/^[0-9a-f-]{36}$/i.test(frame.newConversationId)
				? { newConversationId: frame.newConversationId }
				: {}),
			actorId: attachment.actorId,
			actorKind: "user",
			...(attachment.scopes === null &&
			attachment.actorKind === "user" &&
			!frame.fromAppId
				? { memberChat: true as const }
				: {}),
			text: resumeWork ? "Resume linked task" : frame.text,
			...(resumeWork ? { resumeWorkItemId: frame.resumeWorkItemId } : {}),
			modelId: frame.modelId,
			...(frame.ownModel === true ? { ownModel: true as const } : {}),
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(frame.delivery === "queue" ? { delivery: "queue" as const } : {}),
			attachments: resumeWork ? undefined : frame.attachments,
			focus: resumeWork ? undefined : frame.focus,
			backgroundTask: frame.backgroundTask,
			...(tediId ? { tediId } : {}),
			...(inheritRecipient && !recipient ? { defaultTedi: true } : {}),
			...(typeof frame.fromAppId === "string" &&
			/^[0-9a-f-]{36}$/i.test(frame.fromAppId)
				? { fromAppId: frame.fromAppId }
				: {}),
			...(typeof frame.timeZone === "string"
				? { timeZone: frame.timeZone }
				: {}),
		});
		control(ws, {
			type: "turn.accepted",
			clientTurnId: frame.clientTurnId,
			turnId: started.turnId,
			conversationId: started.conversationId,
		});
	}

	async function decideApprovals(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<
			ClientFrame,
			{ type: "decide_approval" | "decide_approvals" }
		>,
	) {
		const { scope } = attachment;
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
			throw new Error("Choose Always allow on the command card in the app.");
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
				(result) => !result.alreadyDecided && !result.left && !result.stopped,
			).length,
			alreadyDecided: results.filter((result) => result.alreadyDecided).length,
			...(stop ? { stopped: { approvalId: approvalIds[at]!, ...stop } } : {}),
		});
	}

	async function cancelTurn(
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "cancel_turn" }>,
	) {
		await host.cancelTurn(
			scope,
			frame.turnId,
			typeof frame.replyThroughSeq === "number" &&
				Number.isSafeInteger(frame.replyThroughSeq) &&
				frame.replyThroughSeq >= 0
				? frame.replyThroughSeq
				: undefined,
		);
	}

	/** "Edit from here" and "Fork from here": a signed-in person's own action. */
	function changeHistory(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<
			ClientFrame,
			{ type: "rewind_conversation" | "fork_conversation" }
		>,
	) {
		if (attachment.actorKind !== "user" || attachment.scopes !== null)
			throw new Error("Only a signed-in person can do that.");
		const at = {
			conversationId: String(frame.conversationId),
			turnId: String(frame.turnId),
		};
		let conversationId = at.conversationId;
		if (frame.type === "fork_conversation")
			conversationId = host.forkConversation(
				attachment.scope,
				attachment.actorId,
				at,
			).conversationId;
		else host.rewindConversation(attachment.scope, attachment.actorId, at);
		control(ws, {
			type: "history.changed",
			requestId: String(frame.requestId),
			conversationId,
		});
	}

	async function changeQueuedMessage(
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "change_queued_message" }>,
	) {
		if (
			host.queue.changeQueuedMessage(attachment, frame) &&
			!host.runningTurnIn(frame.conversationId)
		)
			await host.scheduleAlarm(Date.now());
	}

	function removeCommandRule(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "remove_command_rule" }>,
	) {
		if (attachment.actorKind !== "user" || attachment.scopes !== null)
			throw new Error("Remove saved command rules in the app.");
		if (typeof frame.ruleId !== "string")
			throw new Error("Name a saved command rule.");
		new CommandRules(host.store).remove(attachment.actorId, frame.ruleId);
		host.sendCommandRules(ws, attachment.actorId);
	}

	async function setApprovalMode(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "set_approval_mode" }>,
	) {
		if (attachment.actorKind !== "user")
			throw new Error("Choose an approval mode in the app.");
		control(ws, {
			type: "approval_mode",
			conversationId: frame.conversationId,
			...(await host.setApprovalMode(attachment.scope, {
				conversationId: frame.conversationId,
				userId: attachment.actorId,
				mode: frame.mode,
			})),
		});
	}

	return {
		changeChatConversation,
		cloudBrowser,
		searchConversations,
		olderConversations,
		messagePage,
		sendTurn,
		decideApprovals,
		cancelTurn,
		changeHistory,
		changeQueuedMessage,
		removeCommandRule,
		setApprovalMode,
	};
}
