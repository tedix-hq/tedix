import type { SavedChatRead } from "@tedix/api-contract/schemas/chat-read";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { createWorkspaceConversations } from "./workspace-conversations";

/**
 * Saves a finished `/read` as the first exchange of a new private chat. No
 * agent ran; the model gets the result as data for the messages that follow.
 */
export function createWorkspaceChatRead(host: {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	store: WorkspaceStorage;
	events: SqlEventLedger;
	conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		"hasConversation" | "announceConversation"
	>;
	bindScope(scope: WorkspaceScope): void;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	markPersonChats(userIds: readonly string[]): void;
	flushPersonChatsSoon(): void;
}) {
	return async (
		scope: WorkspaceScope,
		userId: string,
		read: SavedChatRead,
	): Promise<boolean> =>
		withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return false;
			host.bindScope(scope);
			const { conversationId, tool, text, reply, status, durationMs } = read;
			const turnId = conversationId;
			const created = host.ctx.storage.transactionSync(() => {
				if (host.conversations.hasConversation(scope, conversationId))
					return null;
				const timestamp = Date.now();
				const at = new Date(timestamp).toISOString();
				const title = text.replace(/\s+/g, " ").slice(0, 80);
				host.store.run(
					"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at, without_memory) VALUES (?, ?, ?, ?, ?, ?)",
					conversationId,
					title,
					at,
					at,
					at,
					read.withoutMemory ? 1 : null,
				);
				const updated = host.events.append(conversationId, {
					type: "conversation.updated",
					conversationId,
					title,
					tediId: null,
					...(read.withoutMemory ? { withoutMemory: true as const } : {}),
				});
				const { seq } = host.events.append(conversationId, {
					type: "turn.started",
					turnId,
					text,
					authorId: userId,
					authorKind: "person",
					respondingTediId: null,
				});
				host.store.run(
					"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, text, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?, ?)",
					turnId,
					conversationId,
					at,
					at,
					userId,
					reply,
					seq,
				);
				host.events.append(conversationId, {
					type: "step.finished",
					turnId,
					stepId: turnId,
					tool,
					summary: `Read ${tool}`,
					status,
					durationMs,
					...(read.result ? { result: read.result } : {}),
				});
				host.events.append(conversationId, {
					type: "assistant.done",
					turnId,
					messageId: turnId,
					text: reply,
				});
				const saveForModel = (message: object) =>
					host.store.run(
						"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
						conversationId,
						turnId,
						at,
						JSON.stringify({ ...message, timestamp }),
					);
				saveForModel({
					role: "user",
					content: `${text}\n\n${wrapUntrustedInput(reply, "read_result")}`,
				});
				saveForModel({
					role: "assistant",
					content: [{ type: "text", text: "The person can see this result." }],
					api: "openai-completions",
					provider: "tedix-direct-read",
					model: "none",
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
				});
				host.events.append(conversationId, {
					type: "turn.finished",
					turnId,
					status: "done",
					durationMs,
				});
				host.markPersonChats([userId]);
				return updated;
			});
			if (created) {
				host.conversations.announceConversation(created);
				host.flushPersonChatsSoon();
			}
			return true;
		});
}
