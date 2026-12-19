import { useState } from "react";
import type { StepUpResumeResult } from "@/lib/step-up-auth-types";
import {
	capturedDescopeContinuation,
	capturedStepUpContinuation,
	consumeStepUpIntentRecord,
	isOrphanedStepUpReturn,
	resolveStepUpResume,
	STEP_UP_RESUME_LOST_MESSAGE,
} from "@/lib/step-up-continuation";
import { isLocalOsHost } from "@/shared/descope-provider";

// Several guarded sections can mount together. Report an orphaned return
// only once per document, including when the operation already reported it.
let orphanReturnReported = false;

export function takeOrphanedStepUpReturn(): boolean {
	if (orphanReturnReported || isLocalOsHost()) return false;
	const continuation = capturedStepUpContinuation();
	if (!continuation) return false;
	const record = consumeStepUpIntentRecord(window.sessionStorage);
	if (!isOrphanedStepUpReturn(continuation, record)) return false;
	orphanReturnReported = true;
	return true;
}

/**
 * useStepUpResume — restore a guarded operation after a redirecting step-up.
 *
 * Call it at the level that OWNS the operation's UI (the page, not a dialog
 * that only exists while it is open): it decides once, during the first render,
 * whether this load is the return leg of a step-up belonging to `key`. On
 * `intent`, re-open the operation's UI seeded with the returned input and pass
 * `autoResume` to its `useStepUpAuth`. On `failure`, render the message — the
 * whole point is that a user never sees an unchanged page after a successful
 * identity challenge.
 *
 * The intent is consumed here, out of `sessionStorage`, exactly once per
 * document. A reload cannot resume it a second time, so a replay cannot
 * double-create.
 */
export function useStepUpResume<T>(options: {
	key: string;
	/** Validate the stored payload. Return null to reject a stale shape. */
	parse: (payload: unknown) => T | null;
}): StepUpResumeResult<T> {
	const { key, parse } = options;
	const [result] = useState<StepUpResumeResult<T>>(() => {
		if (isLocalOsHost()) return { intent: null, failure: null };
		const decision = resolveStepUpResume({
			key,
			record: consumeStepUpIntentRecord(window.sessionStorage),
			continuation: capturedDescopeContinuation(),
			now: Date.now(),
		});
		if (decision.kind === "failed") {
			// This hook is reporting the return, so the generic net must not
			// report it a second time from a sibling section.
			orphanReturnReported = true;
			return { intent: null, failure: decision.message };
		}
		if (decision.kind === "idle") return { intent: null, failure: null };
		const intent = parse(decision.payload);
		if (intent === null) {
			orphanReturnReported = true;
			return { intent: null, failure: STEP_UP_RESUME_LOST_MESSAGE };
		}
		return { intent, failure: null };
	});
	return result;
}
