// ─────────────────────────────────────────────────────────────────────────────
// Run terminal state machine
//
// The single named source of truth for the commit/ack invariant: **every
// `run.started` lands EXACTLY ONE terminal event** (`run.completed | run.failed
// | run.canceled`). The terminal is written by one of three converging paths,
// and the `(tediId, runId, kind)` insert-boundary dedup in apps/api
// `insertRuntimeEvent` admits exactly one regardless of which fires:
//
//   - `isolate_body`  — apps/tedi-runtime AgentTediDO seals synchronously:
//     onChatResponse (`run.completed`), onChatError / onChatResponse(status≠
//     "completed") (`run.failed`), and chatRecovery.onExhausted (`run.failed`
//     with a bounded recovery budget). See docs/engineering/tedi/agent-runtime.md.
//   - `api_dispatch`  — apps/api cognitiveRuntime.enqueueMessage writes
//     `run.failed` when the runtime cannot be reached to start the turn.
//   - `orphan_sweep`  — apps/api sweepOrphanRuns (scheduled every 2 min; a
//     12-minute age + multi-kind liveness predicate decides candidacy)
//     synthesizes `run.completed` when durable success evidence exists but the
//     terminal was lost, otherwise `run.failed` with `runtime_dropped`. See
//     docs/engineering/cognition/runtime.md.
//
// Terminal `run.failed` carries `payload.reason: RunTerminalReason` when the
// cause fits an existing category; known observation failures omit it instead of
// blaming the model. The raw error remains available. Where the writer supports
// it, `runtimeMetadata.source: RunTerminalSource` identifies the sealing path.
// ─────────────────────────────────────────────────────────────────────────────

/** The terminal kinds a run can seal to. */
export const RUN_TERMINAL_KINDS = [
	"run.completed",
	"run.failed",
	"run.canceled",
] as const;
export type RunTerminalKind = (typeof RUN_TERMINAL_KINDS)[number];

/**
 * Canonical machine-readable reason a run sealed to a non-success terminal.
 * `run.completed` carries no reason. Keep this the only place these strings are
 * defined; terminal writers must reference these keys, not ad-hoc literals.
 */
export const RUN_TERMINAL_REASONS = {
	recovery_exhausted:
		"Durable chat recovery exhausted its budget (Think onExhausted).",
	llm_error: "The model/provider call errored.",
	empty_message: "The model produced no assistant content.",
	dispatch_failed: "The runtime could not be reached to start the turn.",
	runtime_unavailable:
		"Preflight check determined the runtime is unreachable or stopped; dispatch was never attempted.",
	runtime_dropped:
		"The runtime started the turn but never published a terminal; sealed by the scheduled orphan sweep.",
	canceled_by_user: "A caller stopped or canceled the run.",
} as const;
export type RunTerminalReason = keyof typeof RUN_TERMINAL_REASONS;

/**
 * Classify a failed turn's machine-readable {@link RunTerminalReason} from the
 * terminal error text. Timeouts, runtime resets, tool errors, and model errors
 * retain their own categories even when no assistant prose was emitted.
 * `empty_message` identifies the empty-assistant sentinel without another
 * error; `payload.error` retains the raw diagnostic text. A known
 * workstation observation failure has no truthful category in the existing
 * vocabulary: return undefined so the writer omits reason and retains error.
 */
export function classifyRunTerminalReason(input: {
	/** Raw terminal error text (the `payload.error` string). */
	error: string;
	/** Whether the turn produced any trimmed assistant prose. */
	hasAssistantContent: boolean;
	/** True when the failure is a durable-recovery exhaustion. */
	recovery?: boolean;
}): RunTerminalReason | undefined {
	if (input.recovery) return "recovery_exhausted";
	// Exact current producer envelope (workstation status → workflow continuation
	// → terminal mirror). Only its real diagnostics delimiter may extend it;
	// diagnostic text does not establish a model, runtime-reset, or empty cause.
	const observationUnavailable =
		"workflow errored before terminal: Computer execution status read failed: workstation job observation unavailable";
	if (
		input.error === observationUnavailable ||
		input.error.startsWith(`${observationUnavailable}; diagnostics=`)
	) {
		return undefined;
	}
	const e = input.error.toLowerCase();
	// Genuine no-content turn: the model produced nothing and the only signal is
	// the empty-assistant sentinel (never a masked real error).
	if (!input.hasAssistantContent && /empty_(?:assistant_)?message/.test(e)) {
		return "empty_message";
	}
	// The DO hosting the turn was retired mid-flight (deploy code-update reset,
	// isolate OOM, internal storage reset) — a runtime loss, not a turn failure.
	if (
		/reset because its code was updated|reset.*code update|exceeded (?:its )?memory limit|out of memory|durable object.*reset|storage.*reset/.test(
			e,
		)
	) {
		return "runtime_dropped";
	}
	// A real terminal error (timeout, fail-soft tool failure, model/provider or
	// stream error), with or without partial prose. The raw text stays in
	// `payload.error`; the category is honest instead of a false empty_message.
	return "llm_error";
}

/** Which code path sealed the run (observability — see the writer list above). */
export const RUN_TERMINAL_SOURCES = {
	isolate_body: "apps/tedi-runtime AgentTediDO",
	api_dispatch:
		"apps/api cognitiveRuntime.enqueueMessage dispatch-failure catch",
	orphan_sweep: "apps/api sweepOrphanRuns (scheduled)",
	runtime_resident: "resident runtime path",
} as const;
export type RunTerminalSource = keyof typeof RUN_TERMINAL_SOURCES;
