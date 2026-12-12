import {
	KERNEL_TURN_WATCHDOG_SECONDS,
	kernelErrorMessage,
	withStore,
} from "./kernel-execution";
import { heldInboxWakeChildRunIds } from "./kernel-inbox-wake";
import type { KernelHistoryCheckpoint } from "../rpc/routers/kernel/context-compaction";
import { getKernelContextCache } from "./context-cache";
import {
	type HomeInventorySnapshot,
	inventorySnapshotStorageKey,
	isUsableInventorySnapshot,
} from "./inventory-snapshot";
import type { BaseContext } from "../rpc/context";
import type { KernelTurnWorkResult } from "../rpc/routers/kernel/turn-work";
import type {
	KernelTurnPhase,
	KernelTurnProgress,
	KernelTurnWorkInput,
} from "../rpc/routers/kernel/turn-work-context";
import {
	type AgentMemoryCandidate,
	HOME_RELEVANCE_RECALL_CANDIDATE_LIMIT,
	startRelevanceRecall,
} from "../integrations/cloudflare/agent-memory";
import {
	relevanceRecallStorageKey,
	type StoredRelevanceRecall,
	toStoredRelevanceRecall,
	usablePreviousRelevanceRecall,
} from "./relevance-recall-store";
import { createAnswerDeltaBatcher } from "./answer-delta-batcher";
import {
	createKernelTurnStageTimings,
	type KernelTurnStageTimings,
} from "./turn-stage-timings";
import {
	loadHomeLiveEvents,
	loadKernelTurnDelegation,
	loadTurnWork,
} from "./kernel-lazy";
import { createProgressPersistenceTracker } from "./progress-persistence";
import { createProgressThrottle } from "./progress-throttle";
import { boundKernelActiveTurn, type KernelActiveTurn } from "./kernel-state";
import type { KernelDO } from "./kernel-do";

export type KernelPlannerStepInput = KernelTurnWorkInput & {
	ingressWatchdogId?: string;
};

/**
 * Non-blocking planner flag. When "true", `processTurn` schedules the planner off the DO turn body via `schedule(0,
 * "runPlannerStep")` and returns an async-dispatch sentinel, so `enqueueMessage` acks immediately and the org's single
 * DO thread is freed for concurrent Home turns instead of being held for the full planner pass. Default off. Relies on
 * the `super.alarm()` schedule dispatch added to this file's `alarm()` — a scheduled `runPlannerStep` only fires
 * because of it.
 */
function kernelAsyncPlannerEnabled(env: CloudflareEnv): boolean {
	return (
		(env as unknown as Record<string, string>).KERNEL_ASYNC_PLANNER === "true"
	);
}

/**
 * Marker property set on `processTurn`'s return value when the planner was scheduled async (not run inline).
 * `enqueueMessage` reads it to return the ack path. Kept as a bare string literal (mirrored verbatim in
 * kernel-runtime.ts) so neither module has to import it from the other — kernel-do already imports from kernel-runtime,
 * and a value import back would be a cycle.
 */
const KERNEL_ASYNC_DISPATCH_MARKER = "kernelAsyncDispatched";

/**
 * Steady-state batch interval for durable answer-delta persistence. The first delta flushes immediately; later deltas
 * use one D1 write per 1s window instead of per-token, bounding the cost (e.g. a 5s answer ≈ 6 rows).
 */
const ANSWER_DELTA_FLUSH_INTERVAL_MS = 1_000;

function historyCheckpointStorageKey(conversationId: string): string {
	return `history-checkpoint:${conversationId}`;
}
export const kernelTurn = {
	/** Track active progress and persist delivery events through the turn lifecycle. */
	startTurnProgress(
		this: KernelDO,
		context: BaseContext,
		runId: string,
		conversationId: string,
		organizationId: string,
		stageTimings?: KernelTurnStageTimings,
		streamAttempt = 0,
	) {
		const throttle = createProgressThrottle<KernelActiveTurn>({
			apply: (activeTurn) => {
				this["setState"]({ ...this.state, activeTurn });
			},
		});
		// Streaming-answer accumulator: each `progress.answerDelta` (from the planner's streamObject pass / the delivery
		// chunker) is appended so the throttled (≥1s coalesced) push always carries the full answer-so-far — a coalesced push
		// must not drop intermediate deltas. boundKernelActiveTurn caps the retained progress length. The durable run row
		// keeps the final answer; this accumulator is never persisted.
		let answer = "";
		// `turnContext()` intentionally has no waitUntil. Track every D1 write started by the synchronous progress seam and
		// await the tracker from the async turn finalizer so a DO reset/eviction cannot drop dark SSE data.
		const persistence = createProgressPersistenceTracker();
		// Post-settlement work the turn body hands over (`deps.holdAfterSettle`: auto-title, trace evidence). `end()` parks
		// its drain on the DO's own `waitUntil` so the settled answer returns to the caller at once while the DO stays alive
		// until the work completes — held, never detached. Awaiting it here cost every turn the title LLM call and the trace
		// bundle write (~4 s measured) after the run row was already terminal.
		const afterSettle = createProgressPersistenceTracker();
		// Durable answer-delta batcher: flushes the first answerDelta immediately, then persists `message.delta` events every
		// ~1s. One write per steady-state window, not per token. Fail-soft — never affects the turn.
		const deltaBatcher = createAnswerDeltaBatcher({
			flushIntervalMs: ANSWER_DELTA_FLUSH_INTERVAL_MS,
			persist: (chunk, seq) => {
				// The first flush marks the first-token latency, before the durable write starts.
				stageTimings?.mark("firstAnswerDeltaFlush");
				const createdAt = new Date().toISOString();
				persistence.track(
					loadHomeLiveEvents().then((m) =>
						m.recordHomeAnswerDelta(context, {
							organizationId,
							conversationId,
							runId,
							delta: chunk,
							sequence: seq,
							...(streamAttempt > 0 ? { streamAttempt } : {}),
							createdAt,
						}),
					),
				);
			},
		});
		// Provisional rationale batcher. Same shape and same ~1s cadence as the answer batcher above (first chunk immediate
		// so the operator sees the decision forming instead of a blank screen; one write per later window). The planner's
		// rationale is a sentence or two produced early in the pass, so this adds a couple of `message.reasoning` rows per
		// run — deliberately the same order as today's answer deltas, because `listKernelRuntimeEvents` pages by OFFSET and
		// rows_read grows quadratically in rows-per-run. Display only: nothing reads these rows back into the transcript, the
		// ledger, accounting or approvals.
		const rationaleBatcher = createAnswerDeltaBatcher({
			flushIntervalMs: ANSWER_DELTA_FLUSH_INTERVAL_MS,
			persist: (chunk, seq) => {
				const createdAt = new Date().toISOString();
				persistence.track(
					loadHomeLiveEvents().then((m) =>
						m.recordHomeRationaleDelta(context, {
							organizationId,
							conversationId,
							runId,
							delta: chunk,
							sequence: seq,
							createdAt,
						}),
					),
				);
			},
		});
		// Phase transitions: one durable `message.phase` row per DISTINCT phase (a repeated milestone in the same phase is a
		// label refresh, not a transition).
		let phaseSequence = 0;
		let lastPhase: KernelTurnPhase | null = null;
		const recordPhase = (phase: KernelTurnPhase, detail?: string): void => {
			if (phase === lastPhase) return;
			lastPhase = phase;
			phaseSequence += 1;
			const sequence = phaseSequence;
			const createdAt = new Date().toISOString();
			persistence.track(
				loadHomeLiveEvents().then((m) =>
					m.recordHomePhaseEvent(context, {
						organizationId,
						conversationId,
						runId,
						sequence,
						phase,
						...(detail ? { detail } : {}),
						createdAt,
					}),
				),
			);
		};
		return {
			onProgress: (progress: KernelTurnProgress): void => {
				const phase: KernelTurnPhase | null = progress.phase ?? null;
				if (phase) recordPhase(phase, progress.detail);
				if (progress.answerDelta) {
					answer += progress.answerDelta;
					deltaBatcher.push(progress.answerDelta);
				}
				// Never accumulated into `answer`: the provisional rationale is a display line, not the turn's text.
				if (progress.rationaleDelta) {
					rationaleBatcher.push(progress.rationaleDelta);
				}
				throttle.push(
					boundKernelActiveTurn({
						runId,
						conversationId,
						stage: progress.stage,
						...(lastPhase ? { phase: lastPhase } : {}),
						...(progress.detail ? { detail: progress.detail } : {}),
						...(answer.length > 0 ? { answer } : {}),
						at: new Date().toISOString(),
					}),
				);
			},
			// End-of-stream flush (turn-work `flushStreamedProgress`): runs synchronously after the planner pass and before the
			// terminal row is stamped, so the trailing partial persists ahead of message.completed.
			flush: (): void => {
				deltaBatcher.flush();
				rationaleBatcher.flush();
			},
			end: async (): Promise<void> => {
				deltaBatcher.end();
				rationaleBatcher.end();
				throttle.end();
				await persistence.drain();
				this["ctx"].waitUntil(afterSettle.drain());
			},
			holdAfterSettle: (work: Promise<void>): void => afterSettle.track(work),
		};
	},

	/**
	 * Run one kernel-eligible Home turn inside the DO's own execution context. The caller (`enqueueMessage`) has already
	 * done the persist-first inserts and passes the run identity in `input` — this method never mints ids and never
	 * double-inserts. Returns the same result shape the inline path produces, so `enqueueMessage` can return it verbatim.
	 */
	async processTurn(
		this: KernelDO,
		input: KernelTurnWorkInput,
	): Promise<KernelTurnWorkResult> {
		return withStore(this["env"], this["ctx"], async () => {
			const enteredAtMs = Date.now();
			// Self-restart onto current code if a newer deployment is live (retires the DO-rename tax — see abortIfStaleCode).
			// Must run before any work/persist so the reset is clean; the edge re-drives the turn on the fresh instance.
			this["abortIfStaleCode"](input.callerVersionId);
			this["setState"]({ ...this.state, organizationId: input.organizationId });
			// Start the semantic recall now — before the turn body's dynamic module imports, `turnContext()`, the intercept reads
			// and everything else on the way to context assembly. One recall can take seconds; started inside assembly it becomes
			// the whole `planning → preparing_context` stage. Started here it overlaps the enqueue→work gap; assembly takes it
			// only if it has settled (RELEVANCE_RECALL_BUDGET_MS, default 0) and otherwise blends the conversation's previous
			// stored recall. The helper never rejects, and `agent-memory.ts` is a dependency-free leaf, so this adds nothing to
			// the DO's eager module graph. Ids only: canonical D1 still hydrates and authorizes every candidate before prompt
			// assembly.
			const relevanceCandidates = this["startIngressRecall"](input);
			// Persist recovery before any context read or planner handoff can strand the
			// already-admitted run. The scheduled planner carries this exact watchdog so
			// it does not arm a second one.
			const [watchdogId] = await Promise.all([
				this["armTurnWatchdog"](input),
				this["afterTurnMaintenance"](input.organizationId),
			]);
			const plannerInput: KernelPlannerStepInput = watchdogId
				? { ...input, ingressWatchdogId: watchdogId }
				: input;
			// Non-blocking planner (flag-gated, default off — see `kernelAsyncPlannerEnabled`): schedule the planner off this RPC
			// so the DO thread is freed immediately and concurrent same-org Home turns interleave instead of serializing behind
			// one planner pass. The work runs in `runPlannerStep` via the alarm (which fires because `alarm()` now calls
			// `super.alarm()`). The persist-first run row is already durable, so the ack `enqueueMessage` builds from the
			// sentinel carries the real run id; the caller recovers the answer via the MCP tasks extension (poll task.id). Every
			// turn is an LLM route now (no fast-path short-circuit), so all turns are eligible for off-thread dispatch when the
			// flag is on.
			if (kernelAsyncPlannerEnabled(this["env"])) {
				await this.schedule(0, "runPlannerStep", plannerInput);
				return {
					[KERNEL_ASYNC_DISPATCH_MARKER]: true,
				} as unknown as KernelTurnWorkResult;
			}
			return this.runPlannerStep(
				plannerInput,
				relevanceCandidates,
				enteredAtMs,
			);
		});
	},

	async armTurnWatchdog(
		this: KernelDO,
		input: Pick<
			KernelTurnWorkInput,
			"runId" | "organizationId" | "conversationId"
		>,
	): Promise<string | undefined> {
		try {
			return (
				await this.schedule(KERNEL_TURN_WATCHDOG_SECONDS, "failStuckTurn", {
					runId: input.runId,
					organizationId: input.organizationId,
					conversationId: input.conversationId,
				})
			)?.id;
		} catch (error) {
			console.warn(
				"[kernel] stall-watchdog arm failed (turn proceeds; reconcile is the fallback)",
				kernelErrorMessage(error),
			);
			return undefined;
		}
	},

	/**
	 * Kick off this turn's Agent Memory recall from the raw operator message. Returns `undefined` (assembly starts its own
	 * recall) when the binding or the message is absent. Never rejects. The recall takes seconds (p50 ~5.4 s measured) and
	 * assembly no longer waits for it, so its result is stored per conversation when it settles and the NEXT turn blends
	 * it (`previousRelevanceRecall`). The store runs under `waitUntil`, after this turn's prompt is built or long after
	 * the turn settled; it never writes into the turn that started it.
	 */
	startIngressRecall(
		this: KernelDO,
		input: KernelTurnWorkInput,
	): Promise<AgentMemoryCandidate[]> | undefined {
		const agentMemory = (this["env"] as { AGENT_MEMORY?: AgentMemoryNamespace })
			.AGENT_MEMORY;
		if (!agentMemory || !input.content.trim()) return undefined;
		const candidates = startRelevanceRecall(agentMemory, {
			orgId: input.organizationId,
			query: input.content,
			limit: HOME_RELEVANCE_RECALL_CANDIDATE_LIMIT,
		});
		this["ctx"].waitUntil(
			this["storeCompletedRecall"](
				input.conversationId,
				input.content,
				candidates,
			),
		);
		return candidates;
	},

	/** Persist a settled recall for the conversation's next turn. Fail-soft. */
	async storeCompletedRecall(
		this: KernelDO,
		conversationId: string,
		query: string,
		candidates: Promise<AgentMemoryCandidate[]>,
	): Promise<void> {
		try {
			const row = toStoredRelevanceRecall({
				conversationId,
				query,
				candidates: await candidates,
				completedAt: Date.now(),
			});
			if (!row) return;
			await this["ctx"].storage.put(
				relevanceRecallStorageKey(conversationId),
				row,
			);
		} catch (error) {
			console.warn(
				"[kernel] relevance recall store failed (next turn uses static facts)",
				kernelErrorMessage(error),
			);
		}
	},

	/**
	 * The conversation's persisted compaction checkpoint, or null. Fail-soft:
	 * assembly then replays the full history and compaction starts over.
	 */
	async readPersistedHistoryCheckpoint(
		this: KernelDO,
		conversationId: string,
	): Promise<KernelHistoryCheckpoint | null> {
		try {
			const stored = await this["ctx"].storage.get<KernelHistoryCheckpoint>(
				historyCheckpointStorageKey(conversationId),
			);
			return stored && typeof stored.summary === "string" ? stored : null;
		} catch (error) {
			console.warn(
				"[kernel] history checkpoint read failed (full replay this turn)",
				kernelErrorMessage(error),
			);
			return null;
		}
	},

	/** Persist a new compaction checkpoint for the conversation's next turn. */
	async storePersistedHistoryCheckpoint(
		this: KernelDO,
		conversationId: string,
		checkpoint: KernelHistoryCheckpoint,
	): Promise<void> {
		try {
			await this["ctx"].storage.put(
				historyCheckpointStorageKey(conversationId),
				checkpoint,
			);
		} catch (error) {
			console.warn(
				"[kernel] history checkpoint store failed (next turn refolds)",
				kernelErrorMessage(error),
			);
		}
	},

	/**
	 * The conversation's frozen inventory snapshot, or null. Fail-soft: the
	 * turn then takes a new snapshot (one prefix-cache miss).
	 */
	async readInventorySnapshot(
		this: KernelDO,
		conversationId: string,
	): Promise<HomeInventorySnapshot | null> {
		try {
			const stored = await this["ctx"].storage.get<unknown>(
				inventorySnapshotStorageKey(conversationId),
			);
			return isUsableInventorySnapshot(stored) ? stored : null;
		} catch (error) {
			console.warn(
				"[kernel] inventory snapshot read failed (new snapshot this turn)",
				kernelErrorMessage(error),
			);
			return null;
		}
	},

	async storeInventorySnapshot(
		this: KernelDO,
		conversationId: string,
		snapshot: HomeInventorySnapshot,
	): Promise<void> {
		try {
			await this["ctx"].storage.put(
				inventorySnapshotStorageKey(conversationId),
				snapshot,
			);
		} catch (error) {
			console.warn(
				"[kernel] inventory snapshot store failed (next turn retakes it)",
				kernelErrorMessage(error),
			);
		}
	},

	/**
	 * The conversation's last completed recall, or null when absent, expired
	 * (30 min cap) or unreadable. Fail-soft: assembly then uses static facts.
	 */
	async readPreviousRelevanceRecall(
		this: KernelDO,
		conversationId: string,
	): Promise<StoredRelevanceRecall | null> {
		try {
			const stored = await this["ctx"].storage.get<unknown>(
				relevanceRecallStorageKey(conversationId),
			);
			return usablePreviousRelevanceRecall(stored, {
				conversationId,
				now: Date.now(),
			});
		} catch (error) {
			console.warn(
				"[kernel] relevance recall read failed (static facts this turn)",
				kernelErrorMessage(error),
			);
			return null;
		}
	},

	/**
	 * Run one kernel-eligible Home turn body — the route decision, optional write proposal, direct read, completion patch,
	 * and transcript events. Invoked either inline by `processTurn` (default) or as a scheduled callback dispatched from
	 * `alarm()` when the async planner flag is on. Public because the agents-SDK schedule callback is resolved by method
	 * name. The body is identical to the former inline `processTurn` — only the call site moved.
	 */
	async runPlannerStep(
		this: KernelDO,
		input: KernelPlannerStepInput,
		/** Ingress-started recall from `processTurn`; absent on the scheduled
		 * (async-planner / alarm) path, where assembly starts its own. */
		relevanceCandidates?: Promise<AgentMemoryCandidate[]>,
		/** `processTurn` entry clock: splits enqueue→work into edge→DO and DO→work. */
		enteredAtMs?: number,
	): Promise<KernelTurnWorkResult> {
		return withStore(this["env"], this["ctx"], async () => {
			this["setState"]({ ...this.state, organizationId: input.organizationId });
			let watchdogId = input.ingressWatchdogId;
			if (!watchdogId) {
				[watchdogId] = await Promise.all([
					this["armTurnWatchdog"](input),
					this["afterTurnMaintenance"](input.organizationId),
				]);
			}
			// The scheduled (alarm) path has no ingress recall: start one here so its
			// late result still lands in storage for the conversation's next turn.
			const candidatesInFlight =
				relevanceCandidates ?? this["startIngressRecall"](input);
			const [
				context,
				previousRelevanceRecall,
				previousHistoryCheckpoint,
				previousInventorySnapshot,
			] = await Promise.all([
				this["turnContext"](),
				this["readPreviousRelevanceRecall"](input.conversationId),
				this["readPersistedHistoryCheckpoint"](input.conversationId),
				this["readInventorySnapshot"](input.conversationId),
			]);
			// One stage-timing collector per turn, shared between the turn body (which marks the serial stage boundaries and
			// attaches the snapshot to the run's terminal metadata write) and the progress seam's answer-delta batcher (which
			// marks the first durable flush). Advisory, in-memory only.
			const stageTimings = createKernelTurnStageTimings();
			const progress = this["startTurnProgress"](
				context,
				input.runId,
				input.conversationId,
				input.organizationId,
				stageTimings,
				typeof input.runRowMetadata.redriveCount === "number"
					? input.runRowMetadata.redriveCount
					: 0,
			);
			// Per-turn abort controller (docs/engineering/cognition/kernel-execution-model.md "Operator cancel"): registered
			// before the turn body runs so a `cancelTurn(runId)` RPC landing concurrently (this DO is single-threaded, but the
			// RPC and this method interleave at `await` points) can always find it. `plannerAbortSignal` is threaded into
			// `runKernelTurnWork`'s deps → `runKernel` → `planKernelRoute`, which combines it with its own internal timeout/idle
			// signals.
			const abortController = new AbortController();
			this["turnAbortControllers"].set(input.runId, abortController);
			// Clear active progress exactly once. Cancel the stall watchdog only after
			// the turn settles; an exceptional exit still needs it to terminalize the run.
			let turnEnded = false;
			const endTurn = async (cancelWatchdog: boolean): Promise<void> => {
				if (turnEnded) return;
				turnEnded = true;
				await progress.end();
				if (cancelWatchdog && watchdogId) {
					try {
						await this.cancelSchedule(watchdogId);
					} catch {
						// Best-effort: if the cancel is missed, failStuckTurn's CAS no-ops a turn that already reached a terminal status.
					}
				}
			};
			const { ingressWatchdogId: _ingressWatchdogId, ...turnInput } = input;
			try {
				const result = await (
					await loadTurnWork()
				).runKernelTurnWork(
					{
						...(await loadKernelTurnDelegation()).buildKernelTurnWorkDeps(
							context,
						),
						scheduleRouteRedrive: (saved) => this.scheduleRouteRedrive(saved),
						onProgress: progress.onProgress,
						flushStreamedProgress: progress.flush,
						holdAfterSettle: progress.holdAfterSettle,
						plannerAbortSignal: abortController.signal,
						readSteering: async () => this["runSteering"].read(input.runId),
						...(candidatesInFlight
							? { relevanceCandidates: candidatesInFlight }
							: {}),
						...(previousRelevanceRecall ? { previousRelevanceRecall } : {}),
						...(previousHistoryCheckpoint ? { previousHistoryCheckpoint } : {}),
						onHistoryCheckpoint: (checkpoint) =>
							this["ctx"].waitUntil(
								this["storePersistedHistoryCheckpoint"](
									input.conversationId,
									checkpoint,
								),
							),
						...(previousInventorySnapshot ? { previousInventorySnapshot } : {}),
						onInventorySnapshot: (snapshot) =>
							this["ctx"].waitUntil(
								this["storeInventorySnapshot"](input.conversationId, snapshot),
							),
						// This DO is the org's single kernel instance, so the cache it
						// reads through is the one `invalidateContextCache` reaches.
						contextCache: getKernelContextCache(),
						stageTimings,
					},
					turnInput,
				);
				// Inbox-wake: if a child completion was stranded while this turn ran, arm the wake alarm so it fires shortly after
				// the turn ends. onTurnEnded is fail-soft (never throws).
				this["ctx"].waitUntil(this.onTurnEnded(input.conversationId));
				await endTurn(true);
				// Late stage marks (after the terminal write took its snapshot) ride on the in-memory result only: the enqueue
				// response shows where the time after `completedAt` went; the run row is never rewritten.
				stageTimings.mark("doEnded");
				if (
					input.runRowMetadata.source === "kernel.inboxWakeAlarm" &&
					result?.run?.status === "completed"
				) {
					// Both planner paths share the alarm's durable receipt. The alarm
					// can also recover it if the completion-to-ack handoff is lost.
					try {
						await this["acknowledgeInboxWakeReceipt"](
							context,
							input,
							heldInboxWakeChildRunIds(result.run.metadata),
						);
					} catch (error) {
						console.warn(
							"[inboxWake] receipt acknowledgement failed",
							kernelErrorMessage(error),
						);
					}
				}
				const metadata = result?.run?.metadata;
				const timings =
					metadata && typeof metadata === "object"
						? (metadata as Record<string, unknown>).kernelTurnTimings
						: undefined;
				if (timings && typeof timings === "object") {
					const snapshot = timings as Record<string, unknown>;
					result.run.metadata = {
						...(metadata as Record<string, unknown>),
						kernelTurnTimings: {
							...snapshot,
							stages: {
								...(snapshot.stages as Record<string, number> | undefined),
								...stageTimings.lateStages(),
							},
							...(enteredAtMs !== undefined
								? { doEnterToWorkMs: stageTimings.startedAtMs - enteredAtMs }
								: {}),
						},
					} as typeof result.run.metadata;
				}
				return result;
			} finally {
				// Failed turns need the same durable recovery wake as successful turns.
				try {
					this["ctx"].waitUntil(
						this["afterTurnMaintenance"](input.organizationId),
					);
				} catch (error) {
					console.warn(
						"[kernel] recovery wake registration failed",
						kernelErrorMessage(error),
					);
				}
				await endTurn(false);
				// Only remove our own controller — a redriven turn with the same runId (persist-first idempotency: same run row
				// re-enters runPlannerStep) could otherwise delete a fresher controller registered by the new pass after this stale
				// `finally` runs.
				if (this["turnAbortControllers"].get(input.runId) === abortController) {
					this["turnAbortControllers"].delete(input.runId);
				}
			}
		});
	},
};
