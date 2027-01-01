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
	// caught: a lost trace bundle is logged, never a broken settle.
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
	// runs after the answer has left, held like the trace work, and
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
	return { holdAfterSettle, heldAfterSettle };
}
