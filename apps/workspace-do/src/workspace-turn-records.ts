import { OwnKeyFallbackSchema } from "@tedix/api-contract/schemas/model-fallback";
import { boundedEventText, type SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import {
	STEP_LIMIT_NOTICE,
	type TurnProgress,
	type TurnResult,
} from "./turn-result";
import { stepFailure } from "./turn-failure";
import type { TurnUsage, WireEventBody } from "./wire-events";
import type { TurnRow } from "./workspace-chat-rows";
import { sentAgainRows } from "./workspace-turn-history";
import type { LoopEvent } from "./turn-code-run";

interface WorkspaceTurnRecordsHost {
	readonly store: Pick<
		WorkspaceStorage,
		"delete" | "exec" | "get" | "put" | "run"
	>;
	readonly events: Pick<SqlEventLedger, "append" | "latestSeq" | "ofTurn">;
	readonly ctx: DurableObjectState;
	readonly turn: (turnId: string) => TurnRow | undefined;
}

/** The last event before the model call under way; its reply comes after. */
export const replyStartKey = (turnId: string) => `reply-start:${turnId}`;

export function createWorkspaceTurnRecords(host: WorkspaceTurnRecordsHost) {
	/**
	 * A model call begins. When it is a cut-off call made again, the text that
	 * call already showed no longer counts: the model writes the reply anew.
	 */
	function beginReply(turnId: string, restarted: boolean) {
		const turn = host.turn(turnId);
		if (!turn) return;
		const key = replyStartKey(turnId);
		const afterSeq = host.store.get<number>(key);
		if (
			restarted &&
			afterSeq !== undefined &&
			host.store.exec(
				"SELECT seq FROM events WHERE turn_id = ? AND type = 'assistant.delta' AND seq > ? LIMIT 1",
				turnId,
				afterSeq,
			).length
		)
			host.events.append(turn.conversation_id, {
				type: "reply.restarted",
				turnId,
				afterSeq,
			});
		host.store.put(key, host.events.latestSeq());
	}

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
			case "own_key_fallback": {
				const fallback = OwnKeyFallbackSchema.safeParse(data).data;
				if (fallback)
					body = { type: "turn.own_key_fallback", turnId, fallback };
				break;
			}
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
					status: data.unknown ? "unknown" : data.ok ? "ok" : "error",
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
		sequence?: number,
	) {
		if (host.turn(turnId)?.status !== "running") return;
		const now = new Date().toISOString();
		host.ctx.storage.transactionSync(() => {
			// The sender may lose our reply after this transaction commits. The
			// receipt must survive compaction of the messages it acknowledges.
			if (sequence !== undefined) {
				const [turn] = host.store.exec<{ progress_seq: number }>(
					"SELECT progress_seq FROM turns WHERE turn_id = ? AND conversation_id = ?",
					turnId,
					conversationId,
				);
				if (!turn || !Number.isSafeInteger(sequence) || sequence < 1)
					throw new Error("Invalid turn progress sequence");
				if (sequence <= turn.progress_seq) return;
				if (sequence !== turn.progress_seq + 1)
					throw new Error("Missing earlier turn progress");
				host.store.run(
					"UPDATE turns SET progress_seq = ? WHERE turn_id = ?",
					sequence,
					turnId,
				);
			}
			// Before the count below, which leaves these rows out.
			if (progress.messages.length)
				for (const seq of sentAgainRows(host, conversationId, turnId))
					host.store.run("DELETE FROM messages WHERE seq = ?", seq);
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
			"UPDATE turns SET status = ?, text = ?, error = ?, finished_at = ? WHERE turn_id = ?",
			result.stopReason === "aborted"
				? "cancelled"
				: result.stopReason === "step_ceiling"
					? "failed"
					: "finished",
			result.text,
			result.stopReason === "step_ceiling" ? STEP_LIMIT_NOTICE : null,
			now,
			turnId,
		);
		host.store.run(
			"UPDATE conversations SET updated_at = ? WHERE id = ?",
			now,
			conversationId,
		);
	}

	return { beginReply, emitLoopEvent, saveProgress, persist };
}
