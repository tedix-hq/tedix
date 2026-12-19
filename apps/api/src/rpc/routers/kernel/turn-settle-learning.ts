import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { TurnSettlementOptions } from "./turn-terminal-metadata";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

export function startTurnSettlementLearning(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
) {
	const { organizationId, conversationId, runId, content } = input;
	const { kernelResult, modelUnavailable, assistantContent } = options;
	// Post-settlement work that must not delay the settled answer. `holdAfterSettle`
	// (inline path: `context.waitUntil`; KernelDO: a tracker parked on the DO's
	// waitUntil once the live turn state clears) keeps each promise alive;
	// without a holder the turn body awaits them before resolving, so nothing
	// is ever detached in a context that could drop it. Every held promise is
	// caught: a lost title or trace bundle is logged, never a broken settle.
	const heldAfterSettle: Promise<void>[] = [];
	const holdAfterSettle = (event: string, work: Promise<unknown>): void => {
		const safe = work.then(
			() => undefined,
			(error: unknown) => {
				console.warn({
					component: "kernel.turn_work",
					event,
					error: safeExceptionTopology(error),
				});
			},
		);
		if (deps.holdAfterSettle) deps.holdAfterSettle(safe);
		else heldAfterSettle.push(safe);
	};
	// Deferred history fold (index.ts, dormant without a per-request budget):
	// runs after the answer has left, held like the title and trace work, and
	// persists the checkpoint the next turn starts from.
	if (kernelResult?.deferredHistoryCompaction) {
		try {
			holdAfterSettle(
				"history_compaction_failed",
				kernelResult.deferredHistoryCompaction(),
			);
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "history_compaction_failed",
				error: safeExceptionTopology(error),
			});
		}
	}
	// Conversation auto-title (ChatGPT parity): when this settle completed the
	// conversation's first exchange and no label exists yet, generate a short
	// title from the exchange, after the terminal patch and transcript events
	// are durable — a lost title is acceptable, a broken settle is not. Skipped
	// on model-unavailable turns (no real reply to summarize). The dep owns the
	// guard + LLM + persist. A `void` return means the dep already parked the
	// work on a real `waitUntil`; a returned promise is held as above (bounded:
	// 10s LLM abort inside). The try/catch shields a synchronously throwing sink.
	if (!modelUnavailable && deps.generateConversationTitle) {
		try {
			const titleWork = deps.generateConversationTitle({
				organizationId,
				conversationId,
				runId,
				userContent: content,
				assistantContent,
			});
			if (titleWork)
				holdAfterSettle("conversation_title_dispatch_failed", titleWork);
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "conversation_title_dispatch_failed",
				error: safeExceptionTopology(error),
			});
		}
	}
	return { holdAfterSettle, heldAfterSettle };
}
