import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import type { ChatTurn } from "./workspace-chat-state";
import { turnPlacement } from "./workspace-chat-turn-placement";

type TurnProgressEvent = Extract<
	WorkspaceChatLedgerEvent,
	{
		type:
			| `assistant.${string}`
			| `step.${string}`
			| "turn.usage"
			| "turn.model"
			| "turn.own_key_fallback"
			| "turn.runner"
			| "turn.retrying"
			| "reply.restarted"
			| "turn.finished";
	}
>;

const inRestart = (cut: { afterSeq: number; seq: number }, seq: number) =>
	seq > cut.afterSeq && seq < cut.seq;

export function reduceTurnProgressEvent(
	turns: ChatTurn[],
	event: TurnProgressEvent,
): ChatTurn[] {
	const place = turnPlacement(turns, event);
	switch (event.type) {
		// A completed reply is authoritative even if a facet progress RPC arrives late.
		case "turn.usage":
			return place(event.turnId)((turn) =>
				!turn.replyDone && event.seq > (turn.usageSeq ?? -1)
					? { ...turn, usage: event.usage, usageSeq: event.seq }
					: turn,
			);
		case "turn.model":
			return place(event.turnId)((turn) =>
				!turn.replyDone && event.seq > (turn.modelSeq ?? -1)
					? { ...turn, model: event.model, modelSeq: event.seq }
					: turn,
			);
		case "turn.own_key_fallback":
			return place(event.turnId)((turn) => ({
				...turn,
				ownKeyFallback: event.fallback,
			}));
		case "assistant.delta":
			return place(event.turnId)((before) => {
				const turn = {
					...before,
					written: [
						...(before.written ?? []),
						{ seq: event.seq, text: event.text },
					],
				};
				if (event.seq > (turn.replyThroughSeq ?? Infinity)) return turn;
				// Earlier history can bring text of a cut-off attempt after the restart.
				if (turn.replyRestarts?.some((cut) => inRestart(cut, event.seq)))
					return turn;
				if (
					turn.replyDone &&
					turn.replyDeltas === undefined &&
					turn.replyMessageId === event.messageId
				)
					return turn;
				const replyDeltas = [
					...(turn.replyDeltas ?? []),
					{ seq: event.seq, text: event.text },
				].sort((a, b) => a.seq - b.seq);
				return {
					...turn,
					replyDeltas,
					reply: replyDeltas.map((delta) => delta.text).join(""),
					replyMessageId: event.messageId,
				};
			});
		case "assistant.done":
			return place(event.turnId)((turn) => ({
				...turn,
				reply: event.text,
				replyMessageId: event.messageId,
				replyDone: true,
				replyDoneSeq: event.seq,
				memoryReceipt: event.memoryReceipt,
				replyCompletedAt: event.at,
				replyDeltas: undefined,
				...(event.usage ? { usage: event.usage, usageSeq: event.seq } : {}),
				...(event.model ? { model: event.model, modelSeq: event.seq } : {}),
			}));
		case "step.started":
			return place(event.turnId)((turn) =>
				turn.steps.some((step) => step.stepId === event.stepId)
					? {
							...turn,
							steps: turn.steps.map((step) =>
								step.stepId === event.stepId
									? {
											...step,
											label: event.label,
											kind: event.kind,
											tool: event.tool,
											file: event.file,
											input: event.input,
											startedAt: event.at,
											seq: Math.min(event.seq, step.seq ?? event.seq),
										}
									: step,
							),
						}
					: {
							...turn,
							steps: [
								...turn.steps,
								{
									stepId: event.stepId,
									seq: event.seq,
									label: event.label,
									kind: event.kind,
									tool: event.tool,
									file: event.file,
									input: event.input,
									startedAt: event.at,
									finishedAt: null,
									status: "running",
								},
							],
						},
			);
		case "step.finished":
			return place(event.turnId)((turn) => {
				const exists = turn.steps.some((step) => step.stepId === event.stepId);
				const steps = exists
					? turn.steps.map((step) =>
							step.stepId === event.stepId
								? {
										...step,
										tool: event.tool ?? step.tool,
										file: event.file ?? step.file,
										finishedAt: event.at,
										status: event.status,
										summary: event.summary,
										durationMs: event.durationMs,
										error: event.error,
										detail: event.detail,
										result: event.result,
									}
								: step,
						)
					: [
							...turn.steps,
							{
								stepId: event.stepId,
								seq: event.seq,
								label: event.summary ?? "Step",
								kind: "tool" as const,
								tool: event.tool,
								file: event.file,
								startedAt: event.at,
								finishedAt: event.at,
								status: event.status,
								summary: event.summary,
								durationMs: event.durationMs,
								error: event.error,
								detail: event.detail,
								result: event.result,
							},
						];
				return { ...turn, steps };
			});
		case "turn.runner":
			return place(event.turnId)((turn) => ({
				...turn,
				runner: { machine: event.machine, state: event.state },
			}));
		case "reply.restarted":
			return place(event.turnId)((turn) => {
				if (event.seq > (turn.replyThroughSeq ?? Infinity)) return turn;
				const cut = { afterSeq: event.afterSeq, seq: event.seq };
				const replyRestarts = [...(turn.replyRestarts ?? []), cut];
				// A finished reply already says which final text counts.
				if (turn.replyDone) return { ...turn, replyRestarts };
				const replyDeltas = (turn.replyDeltas ?? []).filter(
					(delta) => !inRestart(cut, delta.seq),
				);
				return {
					...turn,
					replyRestarts,
					replyDeltas,
					reply: replyDeltas.map((delta) => delta.text).join(""),
				};
			});
		case "turn.retrying":
			return place(event.turnId)((turn) => ({
				...turn,
				status: "retrying",
				error: undefined,
				errorKind: undefined,
				finishedAt: null,
				reply: "",
				replyDeltas: undefined,
				written: undefined,
				replyDone: false,
				replyDoneSeq: undefined,
				replyCompletedAt: undefined,
			}));
		case "turn.finished":
			return place(event.turnId)((turn) => {
				const through = event.replyThroughSeq;
				const deltas =
					through === undefined
						? undefined
						: (turn.replyDeltas ?? []).filter((delta) => delta.seq <= through);
				return {
					...turn,
					...(deltas && {
						reply: deltas.map((delta) => delta.text).join(""),
						replyDeltas: deltas,
						replyThroughSeq: through,
					}),
					status: event.status,
					approvalUrl: event.approvalUrl,
					error: event.error,
					errorKind: event.errorKind,
					finishedAt: event.at,
					durationMs: event.durationMs,
					runChanges: event.runChanges,
					replyDone: true,
					steps: turn.steps.map((step) =>
						step.status === "running"
							? {
									...step,
									status: event.status === "done" ? "ok" : "error",
									finishedAt: event.at,
								}
							: step,
					),
				};
			});
	}
}
