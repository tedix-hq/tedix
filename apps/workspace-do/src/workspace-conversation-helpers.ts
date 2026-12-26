import {
	type ChatImportConfirmInput,
	chatImportProviderName,
} from "@tedix/api-contract/schemas/chat-import";
import type { Message } from "@earendil-works/pi-ai";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { ModelPort } from "./model";
import type { WorkspaceStorage } from "./runtime";
import type { ConversationSummary } from "./wire-control-frames";
import type { UsageTotals, WireEvent } from "./wire-events";
import { type TurnRow, respondingTediId } from "./workspace-chat-rows";
import {
	firstMessageTitle,
	generateConversationTitle,
} from "./workspace-conversation-title";
import type { TurnPlan } from "./workspace-plan-types";

export { firstMessageTitle } from "./workspace-conversation-title";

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
	flushPersonChatsSoon(): void;
}

export function createWorkspaceConversationHelpers(
	host: WorkspaceConversationHelperHost,
	announceConversation: (event: WireEvent) => void,
) {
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

	/**
	 * The model a person last asked for in this conversation; null when nobody
	 * picked one. A report repeats the model of the message it answers, so it
	 * does not count as a pick.
	 */
	function conversationModelId(conversationId: string): string | null {
		return (
			host.store.exec<{ model_id: string }>(
				`SELECT json_extract(e.body, '$.requestedModelId') AS model_id
				FROM turns t JOIN events e ON e.seq = t.first_seq
				WHERE t.conversation_id = ?
				AND json_extract(e.body, '$.requestedModelId') IS NOT NULL
				AND json_extract(e.body, '$.runReport') IS NULL
				AND json_extract(e.body, '$.commandReport') IS NULL
				ORDER BY t.first_seq DESC LIMIT 1`,
				conversationId,
			)[0]?.model_id ?? null
		);
	}

	async function importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		{ importId, transcript, part, section }: ChatImportConfirmInput,
	): Promise<boolean> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return false;
			host.bindScope(scope);
			const exists = hasConversation(scope, importId);
			if (exists) {
				// A conversation sent in several requests is filled in order; a
				// request that was saved before is left as it is, so a retry is safe.
				const saved =
					host.store.exec<{ saved: number }>(
						"SELECT COUNT(*) AS saved FROM turns WHERE conversation_id = ?",
						importId,
					)[0]?.saved ?? 0;
				if (!section || saved > section.before) return true;
				if (saved < section.before)
					throw new Error("An earlier part of this import is missing.");
			} else if (section && section.number !== 1)
				throw new Error("An earlier part of this import is missing.");
			// Only the last request, the most recent turns, is given to the model.
			const forModel = !section || section.number === section.count;
			const { provider, title, messages } = transcript;
			const now = new Date();
			const at = now.toISOString();
			const event = host.ctx.storage.transactionSync(() => {
				const append = (
					body: Parameters<SqlEventLedger["append"]>[1],
					at: string,
				) => host.events.append(importId, body, { broadcast: false, at });
				let updated: ReturnType<typeof append> | null = null;
				if (exists)
					host.store.run(
						"UPDATE conversations SET updated_at = ?, last_turn_at = ? WHERE id = ?",
						at,
						at,
						importId,
					);
				else {
					host.store.run(
						"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at) VALUES (?, ?, ?, ?, ?)",
						importId,
						title,
						at,
						at,
						at,
					);
					updated = append(
						{
							type: "conversation.updated",
							conversationId: importId,
							title,
							tediId: null,
						},
						at,
					);
				}
				for (const [index, { role, text, sender }] of messages.entries()) {
					const turnId = crypto.randomUUID();
					const timestamp = now.getTime() - messages.length + index;
					const turnAt = new Date(timestamp).toISOString();
					const started = append(
						{
							type: "turn.started",
							turnId,
							text: role === "user" ? text : "",
							importedFrom: provider,
							...(sender ? { importedSender: sender } : {}),
							...(part && index === 0
								? {
										importPart: {
											number: part.number,
											count: part.count,
											workspaceId: scope.workspaceId,
											...(part.previousImportId
												? { previousConversationId: part.previousImportId }
												: {}),
										},
									}
								: {}),
							...(part?.nextImportId && index === messages.length - 1
								? {
										importNextPart: {
											workspaceId: scope.workspaceId,
											conversationId: part.nextImportId,
										},
									}
								: {}),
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
					if (!forModel) continue;
					const appendMessage = (message: Message) =>
						host.store.run(
							"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
							importId,
							turnId,
							turnAt,
							JSON.stringify(message),
						);
					// Tells the model what it cannot see, and keeps a history that opens
					// in the middle of a reply in the order models accept.
					if (index === 0 && (part || section?.before || role === "assistant"))
						appendMessage({
							role: "user",
							content: part
								? `[Part ${part.number} of ${part.count} of a conversation imported from ${chatImportProviderName(provider)}. The other parts are separate chats.]`
								: section?.before
									? `[Conversation imported from ${chatImportProviderName(provider)}. These are its most recent messages; the person can also read ${section.before} earlier ones in this chat that are not included here.]`
									: `[Conversation imported from ${chatImportProviderName(provider)}.]`,
							timestamp,
						});
					const message: Message =
						role === "user"
							? {
									role,
									content:
										sender === "agent"
											? `[Message from another agent]\n${text}`
											: text,
									timestamp,
								}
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
					appendMessage(message);
				}
				host.markPersonChats([userId]);
				return updated;
			});
			if (event) announceConversation(event);
			host.flushPersonChatsSoon();
			return true;
		});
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
			const title = await generateConversationTitle(model, started.text, reply);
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

	return {
		listConversations,
		hasConversation,
		listConversationTurnIds,
		conversationRecipientTurn,
		conversationTediId,
		conversationModelId,
		importExternalConversation,
		setTitle,
		nameConversation,
	};
}
