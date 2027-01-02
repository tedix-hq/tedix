import type { Message } from "@earendil-works/pi-ai";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { T3_CHAT_PROVIDER } from "@tedix/api-contract/schemas/chat-import";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { ModelPort } from "./model";
import type { WorkspaceStorage } from "./runtime";
import type { ConversationSummary } from "./wire-control-frames";
import type { UsageTotals, WireEvent } from "./wire-events";
import { type TurnRow, respondingTediId } from "./workspace-chat-rows";
import {
	ChatTitleError,
	firstMessageTitle,
	generateConversationTitle,
} from "./workspace-conversation-title";
import { messageText } from "./workspace-side-chat";
import type { TurnPlan } from "./workspace-plan-types";

export { firstMessageTitle } from "./workspace-conversation-title";

// Prefer a person's own message over a handoff, app request, run report or
// imported message, so an updated import keeps the tedi that answers in it.
const CHAT_RECIPIENT_TURN = `SELECT t.turn_id FROM turns t
LEFT JOIN events e ON e.seq = t.first_seq
WHERE t.conversation_id = c.id ORDER BY (
	t.actor_kind = 'user' AND json_extract(e.body, '$.handedFrom') IS NULL
	AND json_extract(e.body, '$.fromAppId') IS NULL
	AND json_extract(e.body, '$.runReport') IS NULL
	AND json_extract(e.body, '$.commandReport') IS NULL
	AND json_extract(e.body, '$.backgroundTask') IS NULL
	AND json_extract(e.body, '$.importedFrom') IS NULL
) DESC, t.started_at DESC, t.first_seq DESC LIMIT 1`;

export interface WorkspaceConversationHelperHost {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	bindScope(scope: WorkspaceScope): void;
	diagnostics(): Partial<WorkspaceLogFields>;
	titleModelFor(plan: TurnPlan): Promise<ModelPort | null>;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	markPersonChats(userIds: readonly string[]): void;
	flushPersonChatsSoon(notify?: readonly string[]): void;
}

export function createWorkspaceConversationHelpers(
	host: WorkspaceConversationHelperHost,
	announceConversation: (event: WireEvent) => void,
) {
	/**
	 * The newest conversations of the list, or of the archive. `before` is the
	 * last row already shown, in the list's own order: pinned, then recency.
	 * `id` reads that one conversation instead, archived or not.
	 */
	function listConversations(
		usage: Map<string, UsageTotals>,
		archived = false,
		before?: { pinned: boolean; at: string; id: string },
		limit = 200,
		id?: string,
	): ConversationSummary[] {
		// Who sent each conversation's first message, read in one pass. With
		// MIN() SQLite takes the other columns from that same earliest turn.
		const starters = new Map(
			host.store
				.exec<{
					conversation_id: string;
					actor_kind: string;
					actor_id: string;
				}>(
					"SELECT conversation_id, actor_kind, actor_id, MIN(started_at) AS first_at FROM turns GROUP BY conversation_id",
				)
				.filter((turn) => turn.actor_kind !== "user")
				.map((turn) => [
					turn.conversation_id,
					{
						kind:
							turn.actor_kind === "tedi"
								? ("tedi" as const)
								: ("agent" as const),
						id: turn.actor_id,
					},
				]),
		);
		return host.store
			.exec<{
				id: string;
				title: string | null;
				updated_at: string;
				last_turn_at: string | null;
				archived_at: string | null;
				pinned_at: string | null;
				running: number;
				pending_approvals: number;
				recipient_tedi_id: string | null;
				side_chat_parent_id: string | null;
				imported_side_chat: number;
				without_memory: number | null;
			}>(
				`SELECT c.id, c.title, c.updated_at, c.last_turn_at, c.archived_at, c.pinned_at, c.without_memory,
				EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id AND t.status = 'running') AS running,
				(SELECT COUNT(*) FROM approvals a WHERE a.conversation_id = c.id AND a.status = 'pending') AS pending_approvals,
				COALESCE(recipient.tedi_id, CASE recipient.actor_kind WHEN 'tedi' THEN recipient.actor_id END) AS recipient_tedi_id,
				COALESCE(json_extract(first.body, '$.sideChatParentId'),
				 (SELECT json_extract(body, '$.sideChatParentId') FROM events WHERE conversation_id = c.id AND type = 'conversation.rewound' AND json_extract(body, '$.sideChatParentId') IS NOT NULL LIMIT 1)) AS side_chat_parent_id,
(json_extract(first.body, '$.importedSideChat') = 1 OR
				 json_extract(first.body, '$.importPart.number') > 1 OR
				 json_extract(first.body, '$.importedSender') = 'agent' OR
				 (json_extract(first.body, '$.importedFrom') = '${T3_CHAT_PROVIDER}'
				  AND (c.title LIKE 'MCP · %' OR c.title LIKE 'DESKTOP · %'))) AS imported_side_chat
				FROM conversations c LEFT JOIN turns recipient ON recipient.turn_id = (${CHAT_RECIPIENT_TURN})
				LEFT JOIN events first ON first.seq = (SELECT MIN(t.first_seq) FROM turns t WHERE t.conversation_id = c.id)
				WHERE ${id ? "c.id = ?" : `c.archived_at IS ${archived ? "NOT NULL" : "NULL"}`}
				${before ? "AND ((c.pinned_at IS NULL) > ? OR ((c.pinned_at IS NULL) = ? AND (c.updated_at, c.id) < (?, ?)))" : ""}
				ORDER BY c.pinned_at IS NULL, c.updated_at DESC, c.id DESC LIMIT ?`,
				...(id ? [id] : []),
				...(before
					? [before.pinned ? 0 : 1, before.pinned ? 0 : 1, before.at, before.id]
					: []),
				limit,
			)
			.map((row) => ({
				id: row.id,
				title: row.title,
				updatedAt: row.updated_at,
				lastTurnAt: row.last_turn_at,
				...(row.running ? { running: true } : {}),
				...(row.pending_approvals
					? { pendingApprovals: row.pending_approvals }
					: {}),
				...(row.archived_at ? { archivedAt: row.archived_at } : {}),
				...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
				...(row.side_chat_parent_id
					? { sideChatParentId: row.side_chat_parent_id }
					: {}),
				...(row.imported_side_chat ? { importedSideChat: true as const } : {}),
				...(row.without_memory ? { withoutMemory: true as const } : {}),
				...(usage.has(row.id) ? { usage: usage.get(row.id) } : {}),
				...(starters.has(row.id) ? { startedBy: starters.get(row.id) } : {}),
				tediId: row.recipient_tedi_id,
			}));
	}

	/** Whether this workspace has the conversation; deleted ones are gone. */
	function hasConversation(
		scope: WorkspaceScope,
		conversationId: string,
	): boolean {
		host.bindScope(scope);
		return (
			host.store.exec(
				"SELECT 1 FROM conversations WHERE id = ?",
				String(conversationId),
			).length > 0
		);
	}

	/** The conversations of these the workspace still has, with their names. */
	function conversationTitles(
		scope: WorkspaceScope,
		conversationIds: readonly string[],
	) {
		host.bindScope(scope);
		return host.store.exec<{
			id: string;
			title: string | null;
			taskLaunchTurnId: string | null;
		}>(
			`SELECT c.id, c.title, (
				SELECT e.turn_id FROM events e
				WHERE e.conversation_id = c.id AND e.turn_id = c.id
					AND e.type = 'turn.started' AND json_extract(e.body, '$.backgroundTask') = 1
				LIMIT 1
			) AS taskLaunchTurnId
			FROM conversations c WHERE c.id IN (SELECT value FROM json_each(?))`,
			JSON.stringify(conversationIds),
		);
	}

	function listConversationTurnIds(
		scope: WorkspaceScope,
		conversationId: string,
	) {
		host.bindScope(scope);
		return host.store
			.exec<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE conversation_id = ?",
				conversationId,
			)
			.map((row) => row.turn_id);
	}

	function conversationRecipientTurn(
		conversationId: string,
	): TurnRow | undefined {
		return host.store.exec<TurnRow>(
			`SELECT recipient.* FROM conversations c
			JOIN turns recipient ON recipient.turn_id = (${CHAT_RECIPIENT_TURN})
			WHERE c.id = ?`,
			conversationId,
		)[0];
	}

	/**
	 * The last message this person sent in the conversation themself. In a
	 * chat several people write in, each one's cloud browser follows their own.
	 */
	function conversationTurnSentBy(
		conversationId: string,
		userId: string,
	): TurnRow | undefined {
		return host.store.exec<TurnRow>(
			`SELECT t.* FROM turns t LEFT JOIN events e ON e.seq = t.first_seq
			WHERE t.conversation_id = ? AND t.actor_kind = 'user' AND t.actor_id = ?
			AND json_extract(e.body, '$.handedFrom') IS NULL
			AND json_extract(e.body, '$.fromAppId') IS NULL
			AND json_extract(e.body, '$.runReport') IS NULL
			AND json_extract(e.body, '$.commandReport') IS NULL
			AND json_extract(e.body, '$.backgroundTask') IS NULL
			AND json_extract(e.body, '$.importedFrom') IS NULL
			ORDER BY t.started_at DESC, t.first_seq DESC LIMIT 1`,
			conversationId,
			userId,
		)[0];
	}

	function conversationTediId(conversationId: string): string | null {
		const turn = conversationRecipientTurn(conversationId);
		return turn ? respondingTediId(turn) : null;
	}

	/**
	 * The model a person last asked for in this conversation; null when nobody
	 * picked one. A report repeats the model of the message it answers, so it
	 * does not count as a pick.
	 */
	/** The model the conversation's last message asked for. */
	function conversationModel(
		conversationId: string,
	): { modelId: string; ownModel?: true } | null {
		const [last] = host.store.exec<{ model_id: string; own: number | null }>(
			`SELECT json_extract(e.body, '$.requestedModelId') AS model_id,
				json_extract(e.body, '$.ownModel') AS own
				FROM turns t JOIN events e ON e.seq = t.first_seq
				WHERE t.conversation_id = ?
				AND json_extract(e.body, '$.requestedModelId') IS NOT NULL
				AND json_extract(e.body, '$.runReport') IS NULL
				AND json_extract(e.body, '$.commandReport') IS NULL
				ORDER BY t.first_seq DESC LIMIT 1`,
			conversationId,
		);
		return last
			? { modelId: last.model_id, ...(last.own ? { ownModel: true } : {}) }
			: null;
	}

	function setTitle(conversationId: string, title: string) {
		const [row] = host.store.exec<{
			updated_at: string;
			last_turn_at: string | null;
			archived_at: string | null;
			pinned_at: string | null;
		}>(
			"SELECT updated_at, last_turn_at, archived_at, pinned_at FROM conversations WHERE id = ?",
			conversationId,
		);
		if (!row || host.store.get(`conversation-transfer:${conversationId}`))
			return;
		// A new name is not activity: the chat keeps its place in the lists.
		host.store.run(
			"UPDATE conversations SET title = ? WHERE id = ?",
			title,
			conversationId,
		);
		announceConversation(
			host.events.append(conversationId, {
				type: "conversation.updated",
				conversationId,
				title,
				// For a list that does not hold this chat yet.
				updatedAt: row.updated_at,
				lastTurnAt: row.last_turn_at,
				archivedAt: row.archived_at,
				pinnedAt: row.pinned_at,
				tediId: conversationTediId(conversationId),
			}),
		);
	}

	/**
	 * Name a conversation after its first reply, in one short call to the
	 * organization's background model, never the turn's. Runs after the reply
	 * was sent; without an admitted background model nothing is sent. A name a person gave, a
	 * later reply or any failure leaves the first-message name in place.
	 */
	async function nameConversation(plan: TurnPlan, reply: string) {
		const { conversationId, turnId } = plan;
		try {
			const [started] = host.events.ofTurn(turnId, "turn.started");
			if (started?.type !== "turn.started") return;
			const placeholder = firstMessageTitle(started.text);
			const unnamed = () => {
				const [row] = host.store.exec<{
					title: string | null;
					answered: number;
				}>(
					"SELECT c.title, (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = c.id AND t.turn_id != ? AND t.status = 'finished') AS answered FROM conversations c WHERE c.id = ?",
					turnId,
					conversationId,
				);
				return (
					!!placeholder && row?.title === placeholder && row.answered === 0
				);
			};
			if (!unnamed()) return;
			const model = await host.titleModelFor(plan);
			if (!model) return;
			const title = await generateConversationTitle(
				model,
				`Message:\n${started.text.slice(0, 2_000)}\n\nReply:\n${reply.slice(0, 2_000)}`,
			);
			if (title && title !== placeholder && unnamed())
				setTitle(conversationId, title);
		} catch (error) {
			workspaceLog.warn("The conversation kept its first-message name", {
				event: "workspace.conversation_title_failed",
				error,
				...host.diagnostics(),
			});
		}
	}

	/**
	 * Name a conversation again, from its first messages and its latest ones.
	 * The person who asked pays for the call, in the same way as for a reply.
	 */
	async function regenerateTitle(
		scope: WorkspaceScope,
		{ conversationId, userId }: { conversationId: string; userId: string },
	): Promise<string> {
		host.bindScope(scope);
		const current = () =>
			host.store.exec<{ title: string | null }>(
				"SELECT title FROM conversations WHERE id = ?",
				conversationId,
			)[0];
		const before = current();
		if (!before) throw new ChatTitleError("Unknown conversation");
		const usesLocalModel = host.store
			.exec<{ model: string | null }>(
				`SELECT DISTINCT coalesce(json_extract(body, '$.requestedModelId'), json_extract(body, '$.model')) AS model
				FROM events WHERE conversation_id = ? AND type IN ('turn.started', 'turn.model')`,
				conversationId,
			)
			.some(({ model }) => isLocalChatModelId(model ?? undefined));
		if (usesLocalModel)
			throw new ChatTitleError(
				"This chat used a model on a computer, so it is not sent to another model for a title. Rename it instead.",
			);
		const [turn] = host.store.exec<{ turn_id: string }>(
			"SELECT turn_id FROM turns WHERE conversation_id = ? ORDER BY first_seq DESC LIMIT 1",
			conversationId,
		);
		const passages = host.store
			.exec<{ message: string }>(
				`SELECT message FROM messages WHERE conversation_id = ?1 AND (
					seq IN (SELECT seq FROM messages WHERE conversation_id = ?1 ORDER BY seq LIMIT 2)
					OR seq IN (SELECT seq FROM messages WHERE conversation_id = ?1 ORDER BY seq DESC LIMIT 6)
				) ORDER BY seq`,
				conversationId,
			)
			.flatMap(({ message }) => {
				const parsed = JSON.parse(message) as Message;
				if (parsed.role !== "user" && parsed.role !== "assistant") return [];
				const text = messageText(parsed).trim();
				return text
					? [
							`${parsed.role === "user" ? "Message" : "Reply"}:\n${text.slice(0, 1_000)}`,
						]
					: [];
			});
		if (!turn || passages.length === 0)
			throw new ChatTitleError("This chat has nothing to name yet.");
		const model = await host.titleModelFor({
			scope,
			turnId: turn.turn_id,
			conversationId,
			actor: {
				id: userId,
				kind: "user",
				organizationId: scope.organizationId,
			},
			actorKind: "user",
			memberId: userId,
			systemPrompt: "",
			history: [],
			userText: "",
		});
		if (!model)
			throw new ChatTitleError(
				"No model is set up to write titles. Rename the chat instead.",
			);
		const title = await generateConversationTitle(
			model,
			passages.join("\n\n"),
		).catch((error: unknown) => {
			workspaceLog.warn("A new chat title could not be written", {
				event: "workspace.conversation_title_failed",
				error,
				...host.diagnostics(),
			});
			return null;
		});
		if (!title)
			throw new ChatTitleError("A new title could not be written. Try again.");
		// A name someone gave meanwhile stays.
		if (current()?.title === before.title && title !== before.title)
			setTitle(conversationId, title);
		return current()?.title ?? title;
	}

	return {
		regenerateTitle,
		listConversations,
		hasConversation,
		conversationTitles,
		listConversationTurnIds,
		conversationRecipientTurn,
		conversationTurnSentBy,
		conversationTediId,
		conversationModel,
		setTitle,
		nameConversation,
	};
}
