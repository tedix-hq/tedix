import { scrubText } from "@tedix/context-core/trace-safety";
import type { CronFirePayload } from "./cron-schedule";

export const CRON_STABILITY_TIMEOUT_MS = 30_000;

/**
 * The start-phase execution stamp `onCronFire` writes to the durable
 * `tedi_cron_executions` ledger (via `HttpPlatformClient.recordCronExecution`)
 * before dispatching the turn workflow. The matching finish stamp is written
 * from `onWorkflowComplete` / the failure mirror when the workflow settles.
 * This ledger is what `flywheel.get_flywheel_cron_status` reports — mechanical
 * evidence a loop ran, independent of anything the LLM chose to write.
 */
export interface CronExecutionStartStamp {
	phase: "started";
	fireKey: string;
	cronName: string;
	runId: string;
	startedAt: string;
}

export interface CronExecutionFinishStamp {
	phase: "finished";
	fireKey: string;
	cronName: string;
	runId: string;
	startedAt: string;
	finishedAt: string;
	status: "failure";
	transitions: Record<string, unknown>;
	error: string;
}

export type CronPreDispatchFailureStage =
	| "stability_error"
	| "dispatch_context_error"
	| "workflow_dispatch_error";

const MAX_CRON_EXECUTION_ERROR_CHARS = 1_000;

function boundedCronExecutionError(error: unknown): string {
	let raw = "unknown runtime error";
	try {
		raw = error instanceof Error ? error.message : String(error);
	} catch {
		// A hostile/non-standard thrown value must not prevent terminal stamping.
	}
	const redacted = scrubText(raw);
	return redacted.length <= MAX_CRON_EXECUTION_ERROR_CHARS
		? redacted
		: `${redacted.slice(0, MAX_CRON_EXECUTION_ERROR_CHARS)}\n…(truncated)`;
}

/**
 * Build the start stamp for a fire, or `null` for unnamed jobs: every
 * cognitive-loop / watcher cron carries a payload name (templates always do;
 * the cron tool's upsert semantics key on it); nameless one-shot reminders are
 * not loop executions and would pollute the health ledger.
 */
export function buildCronExecutionStart(
	payload: Pick<CronFirePayload, "name">,
	fireKey: string,
	runId: string,
	nowMs: number,
): CronExecutionStartStamp | null {
	const cronName = (payload?.name ?? "").trim();
	if (!cronName) return null;
	return {
		phase: "started",
		fireKey,
		cronName,
		runId,
		startedAt: new Date(nowMs).toISOString(),
	};
}

/** Close a named fire that woke but could not cross the runtime stability gate. */
export function buildCronStabilityTimeoutFailure(
	start: CronExecutionStartStamp,
	nowMs: number,
): CronExecutionFinishStamp {
	return {
		phase: "finished",
		fireKey: start.fireKey,
		cronName: start.cronName,
		runId: start.runId,
		startedAt: start.startedAt,
		finishedAt: new Date(nowMs).toISOString(),
		status: "failure",
		transitions: { dispatched: false, stability: "timeout" },
		error: `conversation did not become stable within ${CRON_STABILITY_TIMEOUT_MS}ms`,
	};
}

/**
 * Close a named fire whose pre-dispatch orchestration threw. These are separate
 * from a normal workflow failure because no workflow terminal callback is
 * guaranteed yet; the runtime that opened the row must seal it synchronously.
 */
export function buildCronPreDispatchFailure(
	start: CronExecutionStartStamp,
	nowMs: number,
	stage: CronPreDispatchFailureStage,
	error: unknown,
): CronExecutionFinishStamp {
	const stageTransitions: Record<
		CronPreDispatchFailureStage,
		Record<string, unknown>
	> = {
		stability_error: { dispatched: false, stability: "error" },
		dispatch_context_error: {
			dispatched: false,
			stability: "ready",
			dispatchContext: "error",
		},
		workflow_dispatch_error: {
			dispatched: false,
			stability: "ready",
			dispatchContext: "recorded",
			workflowDispatch: "error",
		},
	};
	return {
		phase: "finished",
		fireKey: start.fireKey,
		cronName: start.cronName,
		runId: start.runId,
		startedAt: start.startedAt,
		finishedAt: new Date(nowMs).toISOString(),
		status: "failure",
		transitions: stageTransitions[stage],
		error: boundedCronExecutionError(error),
	};
}

/**
 * Mechanical transitions summary for a settled cron turn, built from the
 * CHAT_TURN_WORKFLOW result (`{ text, stopReason, toolCalls }`). Defensive:
 * the result crosses a workflow/RPC boundary, so every field is re-checked.
 * Records only observable turn facts — never LLM claims.
 */
export function summarizeCronTurnTransitions(
	result: unknown,
): Record<string, unknown> {
	const r = result as
		| { text?: unknown; stopReason?: unknown; toolCalls?: unknown }
		| null
		| undefined;
	const toolCalls = Array.isArray(r?.toolCalls)
		? r.toolCalls
				.map((call) => {
					const c = call as { name?: unknown; ok?: unknown } | null | undefined;
					return typeof c?.name === "string"
						? { name: c.name, ok: c?.ok === true }
						: null;
				})
				.filter((call): call is { name: string; ok: boolean } => call !== null)
		: [];
	return {
		stopReason: typeof r?.stopReason === "string" ? r.stopReason : null,
		responseChars: typeof r?.text === "string" ? r.text.length : null,
		toolCalls,
	};
}
