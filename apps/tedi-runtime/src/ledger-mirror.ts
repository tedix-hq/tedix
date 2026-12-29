/**
 * Ledger mirror — dual-write of isolate-tier chat turns into the canonical
 * cognitive-runtime event ledger (D1 `tedi_runtime_events`).
 *
 * The DO is the SINGLE EMITTER for these events (no edge mirror). This avoids
 * the double-write inflation risk documented in `docs/engineering/cognition/runtime.md`
 * "Audit 2" for the runtime path.
 *
 * Per turn we emit a deterministic four-event sequence keyed on a stable
 * `runId = "{tediId}:{surface}:{turnKey}"` (turnKey = the inbound client id):
 *
 *   seq 0  message.received   role=user      payload.content = user text
 *   seq 1  run.started        (run boundary)
 *   seq 2  message.completed  role=assistant payload.content = assistant text
 *   seq 3  run.completed
 *
 * seq 2 is sent first so the answer does not wait for the other records;
 * seq 3 is always sent last.
 *
 * Per-call failures are caught individually so one bad write does not lose
 * the rest of the sequence. Every event carries the same deterministic
 * (tediId, runId, sequence) tuple so the API's conflict-do-nothing on
 * `runtimeEventId(...)` makes the mirror idempotent on retries.
 */

import type { BodyExecutionUsage } from "@tedix/api-contract/schemas/body-execution";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { type TediRuntimeEventKind } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { DurableCodePause } from "./durable-codemode-lifecycle";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	approvalRequestedPayload,
	buildConversationCreatedEvent,
	buildEvent,
	failedAssistantMessagePayload,
	messagePayload,
	runCompletedPayload,
	runFailedPayload,
	type TurnBlob,
} from "./ledger-turn-payloads";

export interface MirrorTurnOpts {
	platform: HttpPlatformClient;
	tediId: string;
	organizationId?: string;
	conversationId: string;
	/**
	 * Pre-built STABLE per-turn runId (`{tediId}:{surface}:{turnKey}`), derived
	 * by the caller from the inbound client-generated message id — NOT from a
	 * wall-clock. Threaded through so the `{runId}:{seq}` event-id dedup keys on
	 * the same logical turn across workflow resume / mesh redelivery / DO restart.
	 * `userTurn.ts` / `assistantTurn.ts` are used ONLY for the `createdAt` ISO
	 * timestamps (those are legitimately wall-clock).
	 */
	runId: string;
	userTurn: TurnBlob;
	assistantTurn: TurnBlob;
	/** Cross-layer request trace propagated from the MCP gateway, when present. */
	traceId?: string;
	/**
	 * If true, prepend a `conversation.created` event (sequence -1 → we use
	 * the run id without sequence; first-event-only). The DO tracks whether
	 * a conversationId has already seen a created event in its own state.
	 */
	emitConversationCreated?: boolean;
	/**
	 * Total tokens consumed by this isolate turn (input + output summed across
	 * all inference steps), lifted from the trace-bundle's `scores.json`
	 * `totalTokens` accumulator. Absent (not zero) when no step telemetry was
	 * collected — the same null-absent invariant the kernel side applies so
	 * observers can distinguish "no usage data" from "zero tokens used".
	 */
	tokensUsed?: number | null;
	/**
	 * Canonical per-turn usage breakdown (provider/model + input/output/cache
	 * token counts) for the `run.completed` event's `payload.usage`, promoted into
	 * the typed `TediRuntimeEvent.usage` field on read. The SAME object stamped on
	 * the run's `BodyExecutionResult.usage`; `tokensUsed` stays as the scalar
	 * analytics mirror. Absent when no step telemetry was collected (null-absent).
	 */
	usage?: BodyExecutionUsage | null;
	/** Structured early-stop reason for continuation-required partial turns. */
	stopReason?: string;
	/**
	 * Delivers the run's queued step and tool rows. Runs after the answer is
	 * queued and before the run boundary, so `run.completed` still follows both.
	 */
	drainObservations?: () => Promise<unknown>;
	/** When present, the turn parks instead of emitting run.completed. */
	durableCodePause?: DurableCodePause;
	/**
	 * Durable sink for a TERMINAL event that exhausted in-process retries.
	 * Without it the settlement boundary dies with a console line; with it the
	 * DO persists the event and redrives it on a schedule (idempotent server
	 * dedup makes replays safe).
	 */
	onTerminalDrop?: TerminalDropHandler;
}

function isoFromTs(ts: number): string {
	return new Date(ts).toISOString();
}

/**
 * Runtime event kinds that close a run. A transient failure on one of these
 * strands the run as a ledger orphan (the success/turn_summary landed but the
 * ledger never sees the run finish), so {@link safeRecord} retries these before
 * giving up and escalates a still-failed terminal write to `console.error`.
 * Other events get one sink invocation. The runtime's ordered sink durably
 * queues message.completed before accepting it, fencing terminal delivery behind
 * the reply; raw sinks remain best-effort for non-terminal events.
 */
const TERMINAL_KINDS: ReadonlySet<TediRuntimeEventKind> = new Set([
	"run.completed",
	"run.failed",
	"run.canceled",
]);

/** Terminal-write retry budget + backoff (short — this is on a queued step). */
const TERMINAL_MAX_ATTEMPTS = 3;
const TERMINAL_BACKOFF_MS = 150;

function isTerminalEvent(event: TediRuntimeEvent): boolean {
	return TERMINAL_KINDS.has(event.kind);
}

/**
 * Callback invoked when a TERMINAL event exhausted its in-process retries.
 * The DO passes its outbox enqueue here so the event survives the isolate
 * (DO storage + scheduled redrive) instead of dying with a console line.
 */
export type TerminalDropHandler = (
	event: TediRuntimeEvent,
) => Promise<void> | void;

async function safeRecord(
	platform: HttpPlatformClient,
	event: TediRuntimeEvent,
	label: TediRuntimeEventKind,
	onTerminalDrop?: TerminalDropHandler,
): Promise<void> {
	const terminal = isTerminalEvent(event);
	const maxAttempts = terminal ? TERMINAL_MAX_ATTEMPTS : 1;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			await platform.recordRuntimeEvent(event);
			console.log({
				component: "tedi-runtime-ledger-mirror",
				event: "tedi.ledger.recorded",
				kind: label,
				sequence: event.sequence ?? null,
			});
			return;
		} catch (err) {
			if (attempt < maxAttempts) {
				console.warn({
					component: "tedi-runtime-ledger-mirror",
					event: "tedi.ledger.record_retry",
					kind: label,
					sequence: event.sequence ?? null,
					attempt,
					limit: maxAttempts,
					exception: exceptionTopology(err),
				});
				// Idempotent on the server, so a retry after partial success is safe.
				await new Promise((resolve) =>
					setTimeout(resolve, TERMINAL_BACKOFF_MS * attempt),
				);
				continue;
			}
			if (terminal) {
				// Preserve the alertable marker and durable outbox handoff.
				console.error({
					_tr: "ledger_terminal_dropped",
					component: "tedi-runtime-ledger-mirror",
					event: "tedi.ledger.terminal_dropped",
					kind: label,
					sequence: event.sequence ?? null,
					attempts: maxAttempts,
					outbox: Boolean(onTerminalDrop),
					exception: exceptionTopology(err),
				});
				if (onTerminalDrop) {
					try {
						await onTerminalDrop(event);
					} catch (outboxErr) {
						console.error({
							component: "tedi-runtime-ledger-mirror",
							event: "tedi.ledger.outbox_enqueue_failed",
							kind: label,
							sequence: event.sequence ?? null,
							exception: exceptionTopology(outboxErr),
						});
					}
				}
			} else {
				console.warn({
					component: "tedi-runtime-ledger-mirror",
					event: "tedi.ledger.record_failed",
					kind: label,
					sequence: event.sequence ?? null,
					exception: exceptionTopology(err),
				});
			}
		}
	}
}

async function recordTurnStart(
	opts: Pick<
		MirrorTurnOpts,
		| "platform"
		| "tediId"
		| "conversationId"
		| "runId"
		| "userTurn"
		| "traceId"
		| "emitConversationCreated"
	>,
	userIso: string,
): Promise<void> {
	const {
		platform,
		tediId,
		conversationId,
		runId,
		userTurn,
		traceId,
		emitConversationCreated,
	} = opts;

	if (emitConversationCreated) {
		await safeRecord(
			platform,
			buildConversationCreatedEvent({
				tediId,
				conversationId,
				runId,
				traceId,
				createdAt: userIso,
			}),
			"conversation.created",
		);
	}

	// seq 0 — message.received (user turn)
	await safeRecord(
		platform,
		buildEvent({
			tediId,
			conversationId,
			runId,
			kind: "message.received",
			sequence: 0,
			createdAt: userIso,
			idSuffix: 0,
			payload: messagePayload(userTurn, "user"),
			traceId,
		}),
		"message.received",
	);

	// seq 1 — run.started
	await safeRecord(
		platform,
		buildEvent({
			tediId,
			conversationId,
			runId,
			kind: "run.started",
			sequence: 1,
			createdAt: userIso,
			idSuffix: 1,
			traceId,
		}),
		"run.started",
	);
}

export async function mirrorTurnToLedger(opts: MirrorTurnOpts): Promise<void> {
	const {
		platform,
		tediId,
		conversationId,
		runId,
		userTurn,
		assistantTurn,
		traceId,
		tokensUsed,
		usage,
		durableCodePause,
	} = opts;

	const userIso = isoFromTs(userTurn.ts);
	const assistantIso = isoFromTs(assistantTurn.ts);
	// seq 2 — message.completed (assistant turn; full text, no delta promotion).
	// Sent first because a task shows this answer as a comment as soon as it is
	// recorded. Readers order a run by its timestamps and sequence, not arrival.
	await safeRecord(
		platform,
		buildEvent({
			tediId,
			conversationId,
			runId,
			kind: "message.completed",
			sequence: 2,
			createdAt: assistantIso,
			idSuffix: 2,
			payload: messagePayload(assistantTurn, "assistant"),
			traceId,
		}),
		"message.completed",
	);
	await opts.drainObservations?.();
	await recordTurnStart(opts, userIso);

	if (durableCodePause) {
		await safeRecord(
			platform,
			buildEvent({
				tediId,
				conversationId,
				runId,
				kind: "approval.requested",
				sequence: 3,
				createdAt: assistantIso,
				idSuffix: 3,
				traceId,
				payload: approvalRequestedPayload(durableCodePause),
			}),
			"approval.requested",
		);
		return;
	}

	// seq 3 — run.completed
	await safeRecord(
		platform,
		buildEvent({
			tediId,
			conversationId,
			runId,
			kind: "run.completed",
			sequence: 3,
			createdAt: assistantIso,
			idSuffix: 3,
			traceId,
			payload: runCompletedPayload(tokensUsed, usage, opts.stopReason),
		}),
		"run.completed",
		opts.onTerminalDrop,
	);
}

export interface MirrorFailedTurnOpts {
	platform: HttpPlatformClient;
	tediId: string;
	organizationId?: string;
	conversationId: string;
	/**
	 * Pre-built STABLE per-turn runId (`{tediId}:{surface}:{turnKey}`), derived by
	 * the caller from the inbound client id — the SAME runId the success chain
	 * ({@link MirrorTurnOpts.runId}) would carry, so a failed run correlates with
	 * any partial-success events and stays idempotent on retries.
	 */
	runId: string;
	userTurn: TurnBlob;
	/**
	 * Optional user-facing assistant fallback. Failed MCP turns still return a
	 * helpful assistant message to the caller; when provided, mirror that text
	 * as a completed assistant message before the run.failed boundary so
	 * transcript reads survive reloads.
	 */
	assistantTurn?: TurnBlob;
	/** Cross-layer request trace propagated from the MCP gateway, when present. */
	traceId?: string;
	/** Error text describing why the turn failed. */
	error: string;
	/**
	 * Optional framework-owned chat-recovery context, attached to the terminal
	 * `run.failed` payload as `payload.recovery` when the failure is a recovery
	 * exhaustion. Lets Mission
	 * Control's rationale timeline distinguish a normal turn abort from a
	 * recovery give-up, and trace it back to the recovery incident
	 * (`rootRequestId`) without re-deriving anything. The ledger is NOT a store
	 * for the truncated partial — carry only a short prefix + its full length.
	 */
	recovery?: {
		/** Stable recovery incident identity (`recoveryRootRequestId`). */
		rootRequestId: string;
		/** Per-incident id. */
		incidentId?: string;
		/** Why recovery stopped. */
		reason: string;
		/** Attempts spent before the budget drained, when known. */
		attempts?: number;
		/** Max attempts the framework allowed before terminalizing recovery. */
		maxAttempts?: number;
		/** Whether recovery retried a user turn or continued a partial. */
		recoveryKind?: "retry" | "continue";
		/** Length in characters of whatever partial the turn produced. */
		partialTextLength: number;
		/** Always true on this path — the turn was interrupted, not a hard error. */
		interrupted?: true;
		/**
		 * R2 `bundleUri` of the recovery-incident trace bundle written for this
		 * run, when one was produced. Closes the ledger↔bundle linkage: the
		 * `run.failed` event points at the bundle folder, and the bundle's
		 * `recovery.json` points back at this run/version. Absent when no bundle
		 * could be written (R2 hiccup / no harness version).
		 */
		bundleUri?: string;
	};
	/**
	 * If true, prepend a `conversation.created` event so the conversation is
	 * registered even when its very first turn fails. The DO tracks dedup.
	 */
	emitConversationCreated?: boolean;
	/** Durable sink for a dropped terminal event; see {@link MirrorTurnOpts}. */
	onTerminalDrop?: TerminalDropHandler;
}

/**
 * Mirror a FAILED turn into the ledger. Unlike {@link mirrorTurnToLedger} (the
 * 4-event success chain) this emits the attempt + failure boundary so a turn
 * that aborted (LLM error, empty assistant message, etc.) is visible in
 * `tedi_runtime_events` instead of being indistinguishable from "never
 * happened":
 *
 *   conversation.created (optional, first turn only)
 *   seq 0  message.received   role=user      payload.content = user text
 *   seq 1  run.started        (run boundary)
 *   seq 2  message.completed  role=assistant payload.content = fallback text (optional)
 *   seq 2/3 run.failed        payload.error  = raw failure; reason when classified
 *
 * Shares the same deterministic `runId = "{tediId}:{surface}:{turnKey}"` as the
 * success chain so a failed run correlates with any partial success events
 * (e.g. tool.* emitted before the abort) and stays idempotent on retries.
 * Per-call failures are caught individually (`safeRecord`).
 */
export async function mirrorFailedTurnToLedger(
	opts: MirrorFailedTurnOpts,
): Promise<void> {
	const {
		platform,
		tediId,
		conversationId,
		runId,
		userTurn,
		assistantTurn,
		traceId,
		error,
		recovery,
	} = opts;

	const userIso = isoFromTs(userTurn.ts);
	const failedIso = isoFromTs(Date.now());
	const assistantIso = assistantTurn ? isoFromTs(assistantTurn.ts) : failedIso;

	await recordTurnStart(opts, userIso);

	const hasAssistantContent = Boolean(assistantTurn?.content.trim());
	if (assistantTurn && hasAssistantContent) {
		await safeRecord(
			platform,
			buildEvent({
				tediId,
				conversationId,
				runId,
				kind: "message.completed",
				sequence: 2,
				createdAt: assistantIso,
				idSuffix: 2,
				payload: failedAssistantMessagePayload(assistantTurn, error),
				traceId,
			}),
			"message.completed",
		);
	}

	// seq 2/3 — run.failed (terminal failure boundary)
	const sequence = hasAssistantContent ? 3 : 2;
	await safeRecord(
		platform,
		buildEvent({
			tediId,
			conversationId,
			runId,
			kind: "run.failed",
			sequence,
			createdAt: failedIso,
			idSuffix: sequence,
			payload: runFailedPayload(error, hasAssistantContent, recovery),
			traceId,
		}),
		"run.failed",
		opts.onTerminalDrop,
	);
}
