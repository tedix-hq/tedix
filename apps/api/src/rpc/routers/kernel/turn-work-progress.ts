import type { KernelTurnPhase, KernelTurnProgress } from "./kernel-types";
import type { KernelTurnWorkDeps } from "./turn-work-contracts";

/** Emit an advisory milestone without letting sink errors affect the turn. */
export function emitProgress(
	deps: Pick<KernelTurnWorkDeps, "onProgress">,
	stage: string,
	detail?: string,
	answerDelta?: string,
	phase?: KernelTurnPhase,
): void {
	emitProgressEvent(deps, {
		stage,
		...(detail ? { detail } : {}),
		...(answerDelta ? { answerDelta } : {}),
		...(phase ? { phase } : {}),
	});
}

/** Fail-soft forward of an already-shaped progress event (planner passthrough). */
export function emitProgressEvent(
	deps: Pick<KernelTurnWorkDeps, "onProgress">,
	progress: KernelTurnProgress,
): void {
	if (!deps.onProgress) return;
	try {
		deps.onProgress(progress);
	} catch {
		// Advisory only — never let a progress sink break the turn.
	}
}
