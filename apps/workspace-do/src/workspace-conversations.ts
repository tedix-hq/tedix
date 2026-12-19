import type { ConversationAddress } from "./conversation-transfer";
import {
	type ChatImportConfirmInput,
	chatImportProviderName,
} from "@tedix/api-contract/schemas/chat-import";
import type { Message } from "@earendil-works/pi-ai";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { sumUsageTotals, type SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { ModelPort } from "./model";
import { conversationParticipants } from "./person-chats";
import type { WorkspaceStorage } from "./runtime";
import {
	type WorkspaceSession,
	workspaceSessionAllowed,
} from "./session-access";
import { WEB_SCHEMA } from "./web";
import type {
	ConversationSummary,
	WireControlFrame,
} from "./wire-control-frames";
import type { UsageTotals, WireEvent } from "./wire-events";
import { type TurnRow, respondingTediId } from "./workspace-chat-rows";
import type { TurnPlan } from "./workspace-plan-types";

// Prefer a person's own message over a handoff, app request or run report.
const CHAT_RECIPIENT_TURN = `SELECT t.turn_id FROM turns t
LEFT JOIN events e ON e.seq = t.first_seq
WHERE t.conversation_id = c.id ORDER BY (
	t.actor_kind = 'user' AND json_extract(e.body, '$.handedFrom') IS NULL
	AND json_extract(e.body, '$.fromAppId') IS NULL
	AND json_extract(e.body, '$.runReport') IS NULL
	AND json_extract(e.body, '$.commandReport') IS NULL
	AND json_extract(e.body, '$.backgroundTask') IS NULL
) DESC, t.started_at DESC, t.first_seq DESC LIMIT 1`;

/** A new conversation's name until its first reply names it: the first message. */
function firstMessageTitle(text: string): string {
	return text.replace(/\s+/g, " ").slice(0, 80);
}

const TITLE_PROMPT =
	"Name this conversation in at most six words. Reply with the name only: no quotes, no full stop.";

/** The model's answer as a name of at most six words, or null when it gave none. */
function generatedTitle(answer: string): string | null {
	const line = answer
		.split("\n")
		.map((part) => part.trim())
		.find(Boolean)
		?.replace(/^title:\s*/i, "")
		.replace(/^["'“‘*#\s]+|["'”’*.!\s]+$/g, "");
	const title = (line ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 6)
		.join(" ")
		.slice(0, 80);
	return title || null;
}

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	bindScope(scope: WorkspaceScope): void;
	diagnostics(): Partial<WorkspaceLogFields>;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	titleModelFor(plan: TurnPlan): Promise<ModelPort | null>;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	markPersonChats(userIds: readonly string[]): void;
	flushPersonChatsSoon(): void;
	/** Run after the socket frames already on their way. */
	afterPushes(work: () => Promise<void>): void;
}

/** A workspace's conversation list and each conversation's name, pin, archive and deletion. */
export function createWorkspaceConversations(host: Host) {
	/** The newest 200 conversations of the list, or of the archive. */
	function listConversations(
		usage: Map<string, UsageTotals>,
		archived = false,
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
			}>(
				`SELECT c.id, c.title, c.updated_at, c.last_turn_at, c.archived_at, c.pinned_at,
				EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id AND t.status = 'running') AS running,
				(SELECT COUNT(*) FROM approvals a WHERE a.conversation_id = c.id AND a.status = 'pending') AS pending_approvals,
				COALESCE(recipient.tedi_id, CASE recipient.actor_kind WHEN 'tedi' THEN recipient.actor_id END) AS recipient_tedi_id
				FROM conversations c LEFT JOIN turns recipient ON recipient.turn_id = (${CHAT_RECIPIENT_TURN})
				WHERE c.archived_at IS ${archived ? "NOT NULL" : "NULL"}
				ORDER BY c.pinned_at IS NULL, c.updated_at DESC LIMIT 200`,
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

	function assertConversationWritable(conversationId: string) {
		if (host.store.get(`conversation-transfer:${conversationId}`))
			throw new Error("This conversation is being moved");
	}

	function conversationRow(conversationId: string) {
		assertConversationWritable(conversationId);
		const [row] = host.store.exec<{
			archived_at: string | null;
			pinned_at: string | null;
		}>(
			"SELECT archived_at, pinned_at FROM conversations WHERE id = ?",
			String(conversationId),
		);
		if (!row) throw new Error("Unknown conversation");
		return row;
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

	function conversationTediId(conversationId: string): string | null {
		const turn = conversationRecipientTurn(conversationId);
		return turn ? respondingTediId(turn) : null;
	}

	function ensureConversation(
		conversationId: string | null,
		firstText: string,
		now: string,
		tediId: string | null = null,
		newId?: string,
	): string {
		if (conversationId) {
			const [row] = host.store.exec<{ id: string }>(
				"SELECT id FROM conversations WHERE id = ?",
				conversationId,
			);
			if (!row) throw new Error("Unknown conversation");
			host.store.run(
				"UPDATE conversations SET updated_at = ?, last_turn_at = ? WHERE id = ?",
				now,
				now,
				conversationId,
			);
			return conversationId;
		}
		const id = newId ?? crypto.randomUUID();
		const title = firstMessageTitle(firstText);
		host.store.run(
			"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at) VALUES (?, ?, ?, ?, ?)",
			id,
			title,
			now,
			now,
			now,
		);
		host.events.append(id, {
			type: "conversation.updated",
			conversationId: id,
			title,
			tediId,
		});
		return id;
	}

	async function importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		{ importId, transcript }: ChatImportConfirmInput,
	): Promise<boolean> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return false;
			host.bindScope(scope);
			if (hasConversation(scope, importId)) return true;
			const { provider, title, messages } = transcript;
			const now = new Date();
			const at = now.toISOString();
			const event = host.ctx.storage.transactionSync(() => {
				host.store.run(
					"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at) VALUES (?, ?, ?, ?, ?)",
					importId,
					title,
					at,
					at,
					at,
				);
				const append = (
					body: Parameters<SqlEventLedger["append"]>[1],
					at: string,
				) => host.events.append(importId, body, { broadcast: false, at });
				const updated = append(
					{
						type: "conversation.updated",
						conversationId: importId,
						title,
						tediId: null,
					},
					at,
				);
				for (const [index, { role, text }] of messages.entries()) {
					const turnId = crypto.randomUUID();
					const timestamp = now.getTime() - messages.length + index;
					const turnAt = new Date(timestamp).toISOString();
					const started = append(
						{
							type: "turn.started",
							turnId,
							text: role === "user" ? text : "",
							importedFrom: provider,
							authorId: userId,
							authorKind: "person",
							respondingTediId: null,
						},
						turnAt,
					);
					const reply = role === "assistant" ? text : null;
					if (reply !== null)
						append(
							{
								type: "assistant.done",
								turnId,
								messageId: turnId,
								text: reply,
							},
							turnAt,
						);
					append(
						{ type: "turn.finished", turnId, status: "done", durationMs: 0 },
						turnAt,
					);
					host.store.run(
						"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, text, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?, ?)",
						turnId,
						importId,
						turnAt,
						turnAt,
						userId,
						reply,
						started.seq,
					);
					const message: Message =
						role === "user"
							? { role, content: text, timestamp }
							: {
									role,
									content: [{ type: "text", text }],
									timestamp,
									api: "openai-completions",
									provider: "tedix-chat-import",
									model: chatImportProviderName(provider),
									stopReason: "stop",
									usage: {
										input: 0,
										output: 0,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 0,
										cost: {
											input: 0,
											output: 0,
											cacheRead: 0,
											cacheWrite: 0,
											total: 0,
										},
									},
								};
					host.store.run(
						"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
						importId,
						turnId,
						turnAt,
						JSON.stringify(message),
					);
				}
				host.markPersonChats([userId]);
				return updated;
			});
			announceConversation(event);
			host.flushPersonChatsSoon();
			return true;
		});
	}

	/**
	 * A conversation update is a ledger event, and the ledger sends an event
	 * only to the chats that follow its conversation. This sends it to the
	 * chats that follow another one, so every open list changes.
	 */
	function announceConversation(event: WireEvent) {
		const frame = JSON.stringify(event);
		host.afterPushes(async () => {
			for (const ws of host.ctx.getWebSockets()) {
				const attachment = ws.deserializeAttachment() as
					| (WorkspaceSession & { conversationId?: string | null })
					| null;
				if (
					!attachment?.conversationId ||
					attachment.conversationId === event.conversationId ||
					!(await workspaceSessionAllowed(host.env, attachment))
				)
					continue;
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
	}

	/** Give a conversation a new name. Every open chat hears it. */
	function renameConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; title: string },
	): void {
		host.bindScope(scope);
		const title = String(input.title ?? "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 80);
		if (!title) throw new Error("A conversation needs a name");
		conversationRow(input.conversationId);
		setTitle(input.conversationId, title);
	}

	function setTitle(conversationId: string, title: string) {
		if (
			!host.store.exec(
				"SELECT 1 FROM conversations WHERE id = ?",
				conversationId,
			).length ||
			host.store.get(`conversation-transfer:${conversationId}`)
		)
			return;
		// `updated_at` moves too, so a chat that replays an older name keeps this one.
		host.store.run(
			"UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
			title,
			new Date().toISOString(),
			conversationId,
		);
		announceConversation(
			host.events.append(conversationId, {
				type: "conversation.updated",
				conversationId,
				title,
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
			const answer = await model
				.stream(
					{
						systemPrompt: TITLE_PROMPT,
						messages: [
							{
								role: "user",
								content: `Message:\n${started.text.slice(0, 2_000)}\n\nReply:\n${reply.slice(0, 2_000)}`,
								timestamp: Date.now(),
							},
						],
					},
					{ maxTokens: 200, signal: AbortSignal.timeout(20_000) },
				)
				.result();
			if (answer.stopReason === "error" || answer.stopReason === "aborted")
				return;
			const title = generatedTitle(
				answer.content
					.filter(
						(block): block is { type: "text"; text: string } =>
							block.type === "text",
					)
					.map((block) => block.text)
					.join(""),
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
	 * Archive a conversation, or put it back. An archived conversation keeps
	 * everything; it only leaves the list. Every open chat hears it.
	 */
	function archiveConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; archived: boolean },
	): void {
		host.bindScope(scope);
		const row = conversationRow(input.conversationId);
		if (input.archived === (row.archived_at !== null)) return;
		const now = new Date().toISOString();
		const archivedAt = input.archived ? now : null;
		host.store.run(
			"UPDATE conversations SET archived_at = ?, updated_at = ? WHERE id = ?",
			archivedAt,
			now,
			input.conversationId,
		);
		announceConversation(
			host.events.append(input.conversationId, {
				type: "conversation.updated",
				conversationId: input.conversationId,
				archivedAt,
				tediId: conversationTediId(input.conversationId),
			}),
		);
	}

	function pinConversation(
		scope: WorkspaceScope,
		{
			conversationId,
			pinned,
		}: {
			conversationId: string;
			pinned: boolean;
		},
	): void {
		host.bindScope(scope);
		const row = conversationRow(conversationId);
		if (pinned === (row.pinned_at !== null)) return;
		const now = new Date().toISOString();
		const pinnedAt = pinned ? now : null;
		host.store.run(
			"UPDATE conversations SET pinned_at = ?, updated_at = ? WHERE id = ?",
			pinnedAt,
			now,
			conversationId,
		);
		announceConversation(
			host.events.append(conversationId, {
				type: "conversation.updated",
				conversationId,
				pinnedAt,
				tediId: conversationTediId(conversationId),
			}),
		);
	}

	/**
	 * Delete a conversation with its messages, replies and waiting changes.
	 * This cannot be undone. Files the conversation saved stay in the
	 * workspace. A conversation that is still working is refused, so no reply
	 * writes into a conversation that is gone.
	 */
	function deleteConversation(
		scope: WorkspaceScope,
		conversationId: string,
	): void {
		host.bindScope(scope);
		conversationRow(conversationId);
		if (host.runningTurnIn(conversationId))
			throw new Error("Stop the reply before you delete this conversation");
		removeConversation(conversationId);
	}

	function removeConversation(
		conversationId: string,
		{
			redirect,
			deletedKey,
		}: {
			redirect?: ConversationAddress;
			deletedKey?: string;
		} = {},
	): void {
		// Read before the turns go; their lists drop it on the next flush.
		const participants = conversationParticipants(host.store, conversationId);
		host.ctx.storage.transactionSync(() => {
			// The web grants table exists only once a turn has used the web.
			host.store.run(WEB_SCHEMA);
			for (const turn of host.store.exec<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE conversation_id = ?",
				conversationId,
			))
				host.store.delete(`create-origins:${turn.turn_id}`);
			for (const approval of host.store.exec<{ approval_id: string }>(
				"SELECT approval_id FROM approvals WHERE conversation_id = ?",
				conversationId,
			)) {
				host.store.delete(`approval-result:${approval.approval_id}`);
				host.store.delete(`approval-wait:${approval.approval_id}`);
			}
			for (const table of [
				"approvals",
				"queued_messages",
				"messages",
				"events",
				"turns",
				"web_domain_grants",
				"chat_schedules",
			])
				host.store.run(
					`DELETE FROM ${table} WHERE conversation_id = ?`,
					conversationId,
				);
			host.store.run("DELETE FROM conversations WHERE id = ?", conversationId);
			host.store.delete(`decision-notes:${conversationId}`);
			host.store.delete(`compaction:${conversationId}`);
			for (const prefix of [
				"approval-mode",
				"work-link",
				"work-offer",
				"work-report",
				"work-subscribe",
			])
				host.store.deleteKeysWithPrefix?.(`${prefix}:${conversationId}:`);
			if (deletedKey) host.store.put(deletedKey, true);
			if (redirect) {
				host.store.put(`conversation-redirect:${conversationId}`, redirect);
				host.store.delete(`conversation-transfer:${conversationId}`);
				host.store.put(
					"conversation-transfers",
					(host.store.get<string[]>("conversation-transfers") ?? []).filter(
						(id) => id !== conversationId,
					),
				);
			}
		});
		host.markPersonChats(participants);
		host.flushPersonChatsSoon();
		workspaceLog.info("Workspace conversation deleted", {
			event: "workspace.conversation_deleted",
			...host.diagnostics(),
		});
		const usage = sumUsageTotals(host.events.usageByConversation().values());
		const frame = JSON.stringify({
			type: "conversation.deleted",
			conversationId,
			cursor: host.events.latestSeq(),
			...(usage ? { usage } : {}),
		} satisfies WireControlFrame);
		// After the events already on their way, so no chat sees the
		// conversation come back.
		host.afterPushes(async () => {
			for (const ws of host.ctx.getWebSockets()) {
				if (
					!(await workspaceSessionAllowed(host.env, ws.deserializeAttachment()))
				)
					continue;
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
	}

	return {
		listConversations,
		hasConversation,
		listConversationTurnIds,
		assertConversationWritable,
		conversationRow,
		conversationRecipientTurn,
		conversationTediId,
		ensureConversation,
		importExternalConversation,
		announceConversation,
		renameConversation,
		nameConversation,
		archiveConversation,
		pinConversation,
		deleteConversation,
		removeConversation,
	};
}
