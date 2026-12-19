import { boundedEventText, type SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { TurnProgress, TurnResult } from "./turn-loop";
import { stepFailure } from "./turn-failure";
import type { TurnUsage, WireEventBody } from "./wire-events";
import type { TurnRow } from "./workspace-chat-rows";
import type { LoopEvent } from "./workspace-turn-loop";

interface WorkspaceTurnRecordsHost {
	readonly store: Pick<WorkspaceStorage, "delete" | "put" | "run">;
	readonly events: Pick<SqlEventLedger, "append">;
	readonly ctx: DurableObjectState;
	readonly turn: (turnId: string) => TurnRow | undefined;
}

export function createWorkspaceTurnRecords(host: WorkspaceTurnRecordsHost) {
	function emitLoopEvent(
		conversationId: string,
		turnId: string,
		event: LoopEvent,
	) {
		if (host.turn(turnId)?.status !== "running") return;
		const data = event.data ?? {};
		let body: WireEventBody | null = null;
		switch (event.type) {
			case "model_started":
				body = { type: "turn.model", turnId, model: String(data.model) };
				break;
			case "usage_updated":
				body = {
					type: "turn.usage",
					turnId,
					usage: data.usage as TurnUsage,
				};
				break;
			case "text_delta":
				body = {
					type: "assistant.delta",
					turnId,
					messageId: turnId,
					text: String(data.text ?? ""),
				};
				break;
			case "tool_call_started":
				// The same step the finished code then fills in and runs.
				if (typeof data.toolCallId === "string")
					body = {
						type: "step.started",
						turnId,
						stepId: data.toolCallId,
						label: "Planning the next step",
						kind: "code",
						tool: "run_code",
					};
				break;
			case "code_started":
				body = {
					type: "step.started",
					turnId,
					stepId: String(data.toolCallId),
					label: "Running a script",
					kind: "code",
					tool: "run_code",
					...(typeof data.code === "string"
						? { input: { code: boundedEventText(data.code) } }
						: {}),
				};
				break;
			case "code_finished":
			case "approval_required":
				body = {
					type: "step.finished",
					turnId,
					stepId: String(data.toolCallId),
					status: data.ok ? "ok" : "error",
					durationMs: Number(data.durationMs ?? 0),
					...(data.error ? stepFailure(String(data.error)) : {}),
					...(typeof data.result === "string"
						? { result: boundedEventText(data.result) }
						: {}),
				};
				break;
			case "compacting":
				body = {
					type: "step.started",
					turnId,
					stepId: `${turnId}:compaction`,
					label: "Summarising earlier conversation",
					kind: "think",
				};
				break;
			case "compacted":
				body = {
					type: "step.finished",
					turnId,
					stepId: `${turnId}:compaction`,
					status: "ok",
					durationMs: 0,
				};
				// The thread marks where earlier messages stopped being sent whole.
				host.events.append(conversationId, {
					type: "conversation.summarized",
					turnId,
				});
				break;
			default:
				body = null;
		}
		if (body) host.events.append(conversationId, body);
	}

	/** Store a turn's progress at once, so a stop or crash keeps it. */
	function saveProgress(
		conversationId: string,
		turnId: string,
		progress: TurnProgress,
	) {
		if (host.turn(turnId)?.status !== "running") return;
		const now = new Date().toISOString();
		host.ctx.storage.transactionSync(() => {
			if (progress.compaction) {
				host.store.put(
					`compaction:${conversationId}`,
					progress.compaction.summary,
				);
				// The model reads a bounded tail. Keep its exact suffix, so rows outside
				// that window cannot reappear in the next prompt.
				host.store.run(
					"DELETE FROM messages WHERE conversation_id = ? AND seq <= (SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)",
					conversationId,
					conversationId,
					progress.compaction.retainedMessages,
				);
			}
			for (const message of progress.messages) {
				// Once the assistant's tool calls are saved, their effects may start.
				if (message.role === "assistant")
					host.store.delete(`turn-checkpoint:${turnId}`);
				host.store.run(
					"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
					conversationId,
					turnId,
					now,
					JSON.stringify(message),
				);
			}
			host.store.run(
				"UPDATE conversations SET updated_at = ? WHERE id = ?",
				now,
				conversationId,
			);
		});
	}

	function persist(conversationId: string, turnId: string, result: TurnResult) {
		const now = new Date().toISOString();
		host.store.run(
			"UPDATE turns SET status = ?, text = ?, finished_at = ? WHERE turn_id = ?",
			result.stopReason === "aborted" ? "cancelled" : "finished",
			result.text,
			now,
			turnId,
		);
		host.store.run(
			"UPDATE conversations SET updated_at = ? WHERE id = ?",
			now,
			conversationId,
		);
	}

	return { emitLoopEvent, saveProgress, persist };
}
