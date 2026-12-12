/** Org-scoped durable kernel execution, reconciliation, progress and wake recovery. */
// Database queries, context, and their consumers load inside async operations.
// A static import here evaluates the full D1 schema on every Worker startup.
import { kernelErrorMessage, withStore } from "./kernel-execution";
import { kernelInboxWake } from "./kernel-inbox-wake";
import { kernelRecovery } from "./kernel-run-reconcile";
import { kernelTurn, type KernelPlannerStepInput } from "./kernel-process-turn";
import {
	blockedDescendantsHost,
	processBlockedDescendantAlarm,
	mirrorChildApprovalBlocked,
	clearChildApprovalBlocked,
} from "./kernel-blocked-descendants";
import type { KernelHistoryCheckpoint } from "../rpc/routers/kernel/context-compaction";
import { AIChatAgent } from "@cloudflare/ai-chat";

import { getKernelContextCache } from "./context-cache";
import { type HomeInventorySnapshot } from "./inventory-snapshot";

import type { BaseContext } from "../rpc/context";
import type { KernelTurnWorkResult } from "../rpc/routers/kernel/turn-work";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-context";
import { type AgentMemoryCandidate } from "../integrations/cloudflare/agent-memory";
import { ensureKernelWakeSchedule } from "./kernel-wake-schedule";
import { type StoredRelevanceRecall } from "./relevance-recall-store";

import { recoverPendingInboxWake } from "./inbox-wake-recovery";
import { loadRuntimeSubmissionBridge } from "./kernel-lazy";
import { INITIAL_KERNEL_STATE, type KernelState } from "./kernel-state";
import { abortKernelTurn } from "./turn-abort";
import { HomeRunSteering } from "./run-steering";
import type { RuntimeRunSteeringInput } from "@tedix/api-contract/schemas/kernel-runtime";
/** A person tapping confirm in the chat; well inside the turn watchdog. */
const KERNEL_TURN_STUCK_DETAIL =
	"Home could not continue this turn before the timeout. Your message is saved; please try again shortly.";

/**
 * Type alias keeping the conceptual `KernelDO` name for type-only imports (`DurableObjectNamespace<KernelDO>`). The
 * runtime class is the one named on the right-hand side below. It is renamed through state-preserving
 * `renamed_classes` migrations (apps/api/wrangler.jsonc) to force the always-active org kernel object to restart on
 * current code: an active org object never hibernates (continuous org turns + reconcile alarms), so it otherwise
 * keeps running old code across deploys. The rename evicts the old instance, and the next `idFromName(org)` boots a
 * fresh object over the migrated storage.
 */
export type KernelDO = KernelDOv4;

export class KernelDOv4 extends AIChatAgent<CloudflareEnv, KernelState> {
	override initialState: KernelState = INITIAL_KERNEL_STATE;

	/**
	 * Re-arm persisted child-completion delivery on every cold activation. `kernel_wake_queue` is canonical and is written
	 * before the child notifier calls this DO. Consequently the RPC that activates a cold instance can recover a
	 * previously dropped alarm before `scheduleWakeAlarm()` itself is entered. This keeps the five-minute reconciliation
	 * sweep as a backstop, not the normal recovery path.
	 */
	override async onStart(): Promise<void> {
		return withStore(this.env, this.ctx, async () => {
			// Warm the turn-context module on every cold activation so the first `processTurn` on this instance does not pay the
			// dynamic import between `enqueuedAt` and `workStartedAt`. Not awaited: the import is memoized and `turnContext()`
			// joins it.
			void this.turnContextModule().catch(() => {});
			const organizationId =
				this.state.organizationId ?? this.ctx.id.name ?? null;
			if (!organizationId) return;
			try {
				const context = await this.turnContext();
				await recoverPendingInboxWake({
					delayMs: this.inboxWakeDelayMs(),
					hasPendingWake: async () =>
						(
							await import("@tedix/db/queries/kernel-do-storage")
						).hasPendingKernelWake(context.db, organizationId),
					ensureAlarm: (targetMs) => this.ensureStorageAlarm(targetMs),
				});
			} catch (error) {
				console.warn(
					"[inboxWake] cold-start recovery failed",
					kernelErrorMessage(error),
				);
			}
		});
	}

	private inboxWakeDelayMs(): number {
		return kernelInboxWake.inboxWakeDelayMs.call(this);
	}

	/**
	 * Per-turn abort controllers, keyed by runId. Created in `runPlannerStep` around the `runKernelTurnWork` call and
	 * removed in its `finally` — a DO is single-threaded per isolate, so a plain in-memory `Map` is safe (no cross-request
	 * race). `cancelTurn` aborts the entry for a runId if one is still live; a turn that already settled (or never ran on
	 * this isolate — e.g. after an `abortIfStaleCode` restart) simply has no entry, and the cancel is a fail-soft no-op
	 * there (the existing pre-materialize cancel gate + durable submission-ledger abort stamp still own correctness in
	 * that case — see docs/engineering/cognition/kernel-execution-model.md "Operator cancel").
	 */
	private readonly turnAbortControllers = new Map<string, AbortController>();
	private readonly runSteering = new HomeRunSteering(this.ctx.storage.kv);

	async controlRunSteering(input: RuntimeRunSteeringInput) {
		return withStore(this.env, this.ctx, async () => {
			if (input.action === "enqueue") {
				const { getKernelRuntimeRun } =
					await import("@tedix/db/queries/kernel-runtime-runs");
				const context = await this.turnContext();
				const organizationId = this.state.organizationId ?? this.ctx.id.name;
				if (!organizationId)
					throw new Error("Home organization is unavailable");
				const run = await getKernelRuntimeRun(context.db, {
					id: input.runId,
					organizationId,
				});
				if (
					!run ||
					run.conversationId !== input.sessionKey ||
					!["queued", "running"].includes(run.status)
				)
					throw new Error("Home run is no longer active");
			}
			return this.runSteering.control(input);
		});
	}

	/**
	 * Synthetic per-turn context: the DO has no inbound oRPC request — auth already happened in the RPC handler for
	 * `processTurn`. `createContext` only needs the env to build the D1 client; the placeholder request supplies
	 * headers/url shape. Deliberately no `waitUntil`: `DurableObjectState.waitUntil` is a lifetime no-op, and this
	 * instance can be aborted (`ctx.abort` version reset) or idled between turns — a promise detached under a fake
	 * waitUntil is silently dropped (live-observed: auto-titles vanishing without a breadcrumb). Deps that branch on
	 * `context.waitUntil` (e.g. the conversation auto-title sink in `buildKernelTurnWorkDeps`) therefore fall into their
	 * awaited path here, which is the correct durability lever. Do not thread `this.ctx.waitUntil` in.
	 */
	private async turnContext(): Promise<BaseContext> {
		const { createContext } = await this.turnContextModule();
		return createContext(new Request("https://kernel.internal/turn"), this.env);
	}

	/**
	 * The `../rpc/context` module, imported once per isolate. Kept dynamic so the DO's eager module graph stays small;
	 * memoized so only the first caller (normally `onStart`) pays the import and every turn after it resolves on a settled
	 * promise. A failed import is dropped so the next caller retries instead of inheriting a poisoned promise.
	 */
	private contextModule: Promise<typeof import("../rpc/context")> | null = null;

	private turnContextModule(): Promise<typeof import("../rpc/context")> {
		this.contextModule ??= import("../rpc/context").catch((error: unknown) => {
			this.contextModule = null;
			throw error;
		});
		return this.contextModule;
	}

	/**
	 * Version-triggered self-restart — retires the DO-rename tax (v9/v10/…). Why: a Durable Object only loads new code
	 * when it shuts down + restarts (docs: durable-objects/concepts/durable-object-lifecycle — "New Worker deployments
	 * with code updates" cause a shutdown, but only once the DO leaves memory, which needs 10s idle + no
	 * setTimeout/WebSocket/in-flight-fetch/ outbound-connection). This org DO is continuously active, so it never
	 * hibernates → keeps stale code across deploys. Renaming the class forced a fresh instance; this replaces that. How:
	 * `this.env.CF_VERSION_METADATA.id` is this instance's own code version (fixed at construction). The edge caller
	 * (`enqueueMessage`) is always on the latest deployed version and passes its id as `callerVersionId`. If they differ,
	 * a newer deployment is live but this instance is stale → `ctx.abort` forcibly resets it (docs:
	 * durable-objects/api/state — "forcibly reset a Durable Object"; uncatchable). The current turn errors out and
	 * re-drives on the fresh instance (persist-first run row + durable submission ledger make it idempotent). No loop: a
	 * freshly-booted instance has own===latest. Benign if the binding ever reports latest instead of own — it simply
	 * no-ops.
	 */
	private abortIfStaleCode(callerVersionId?: string | null): void {
		if (!callerVersionId) return;
		const ownVersionId = (this.env as { CF_VERSION_METADATA?: { id?: string } })
			.CF_VERSION_METADATA?.id;
		if (!ownVersionId || ownVersionId === callerVersionId) return;
		console.warn(
			`[kernel-do] code-update detected (own ${ownVersionId} → deployed ${callerVersionId}); aborting to reload`,
		);
		// Uncatchable forced reset — the next request boots this DO on current code.
		this.ctx.abort(`kernel code-update: ${ownVersionId} -> ${callerVersionId}`);
	}

	private async ensureStorageAlarm(targetMs: number): Promise<void> {
		await ensureKernelWakeSchedule(this, targetMs);
	}

	/** The SDK owns the wake; alarm() drains custom timers after SDK jobs retire. */
	async wakeKernelTimers(): Promise<void> {
		return withStore(this.env, this.ctx, async () => {});
	}

	private blockedDescendantsHost() {
		return blockedDescendantsHost(this);
	}

	private async processBlockedDescendantAlarm(): Promise<void> {
		return processBlockedDescendantAlarm(this.blockedDescendantsHost());
	}

	async mirrorChildApprovalBlocked(input: {
		parentConversationId: string;
		childRunId: string;
		approvalRequestId: string;
		delegatedTediId?: string | null;
	}): Promise<void> {
		return withStore(this.env, this.ctx, async () => {
			return mirrorChildApprovalBlocked(this.blockedDescendantsHost(), input);
		});
	}

	async clearChildApprovalBlocked(input: {
		parentConversationId: string;
		childRunId: string;
		approvalRequestId?: string | null;
	}): Promise<void> {
		return withStore(this.env, this.ctx, async () => {
			return clearChildApprovalBlocked(this.blockedDescendantsHost(), input);
		});
	}

	private startTurnProgress(
		...args: Parameters<typeof kernelTurn.startTurnProgress>
	) {
		return kernelTurn.startTurnProgress.call(this, ...args);
	}

	async processTurn(input: KernelTurnWorkInput): Promise<KernelTurnWorkResult> {
		return kernelTurn.processTurn.call(this, input);
	}

	private async armTurnWatchdog(
		...args: Parameters<typeof kernelTurn.armTurnWatchdog>
	): Promise<string | undefined> {
		return kernelTurn.armTurnWatchdog.call(this, ...args);
	}

	private startIngressRecall(
		...args: Parameters<typeof kernelTurn.startIngressRecall>
	): Promise<AgentMemoryCandidate[]> | undefined {
		return kernelTurn.startIngressRecall.call(this, ...args);
	}

	private async storeCompletedRecall(
		...args: Parameters<typeof kernelTurn.storeCompletedRecall>
	): Promise<void> {
		return kernelTurn.storeCompletedRecall.call(this, ...args);
	}

	private async readPersistedHistoryCheckpoint(
		...args: Parameters<typeof kernelTurn.readPersistedHistoryCheckpoint>
	): Promise<KernelHistoryCheckpoint | null> {
		return kernelTurn.readPersistedHistoryCheckpoint.call(this, ...args);
	}

	private async storePersistedHistoryCheckpoint(
		...args: Parameters<typeof kernelTurn.storePersistedHistoryCheckpoint>
	): Promise<void> {
		return kernelTurn.storePersistedHistoryCheckpoint.call(this, ...args);
	}

	private async readInventorySnapshot(
		...args: Parameters<typeof kernelTurn.readInventorySnapshot>
	): Promise<HomeInventorySnapshot | null> {
		return kernelTurn.readInventorySnapshot.call(this, ...args);
	}

	private async storeInventorySnapshot(
		...args: Parameters<typeof kernelTurn.storeInventorySnapshot>
	): Promise<void> {
		return kernelTurn.storeInventorySnapshot.call(this, ...args);
	}

	private async readPreviousRelevanceRecall(
		...args: Parameters<typeof kernelTurn.readPreviousRelevanceRecall>
	): Promise<StoredRelevanceRecall | null> {
		return kernelTurn.readPreviousRelevanceRecall.call(this, ...args);
	}

	async runPlannerStep(
		input: KernelPlannerStepInput,
		/** Ingress-started recall from `processTurn`; absent on the scheduled
		 * (async-planner / alarm) path, where assembly starts its own. */
		relevanceCandidates?: Promise<AgentMemoryCandidate[]>,
		/** `processTurn` entry clock: splits enqueue→work into edge→DO and DO→work. */
		enteredAtMs?: number,
	): Promise<KernelTurnWorkResult> {
		return kernelTurn.runPlannerStep.call(
			this,
			input,
			relevanceCandidates,
			enteredAtMs,
		);
	}

	private async acknowledgeInboxWakeReceipt(
		...args: Parameters<typeof kernelInboxWake.acknowledgeInboxWakeReceipt>
	): Promise<void> {
		return kernelInboxWake.acknowledgeInboxWakeReceipt.call(this, ...args);
	}

	async scheduleRouteRedrive(input: KernelTurnWorkInput): Promise<void> {
		return kernelRecovery.scheduleRouteRedrive.call(this, input);
	}

	async redriveRoute(
		input: Pick<
			KernelTurnWorkInput,
			"runId" | "organizationId" | "conversationId"
		>,
	): Promise<boolean> {
		return kernelRecovery.redriveRoute.call(this, input);
	}

	/**
	 * Abort an in-flight kernel turn's LLM pass. Best-effort RPC called from `cancelKernelRunCore` (`kernel-runtime.ts`)
	 * after it durably marks the run row `canceled` — this only stops the wasted token burn; the actual cancel settle is
	 * owned by the turn body's pre-materialize cancel gate (which sees the already-`canceled` DB row regardless of whether
	 * this RPC ever reaches the DO or finds a live controller). Follows the same public-RPC-entrypoint pattern as
	 * `processTurn` — see `abortIfStaleCode` for the sibling "self-correct via DO RPC" convention. Fail-soft by
	 * construction: a runId with no live controller (turn already settled, never ran on this isolate, or ran on a
	 * since-evicted isolate) is a normal no-op, not an error — the caller must never fail the cancel RPC over this.
	 * Returns whether a live controller was actually aborted, for logging/observability only.
	 */
	async cancelTurn(runId: string): Promise<boolean> {
		return withStore(this.env, this.ctx, async () => {
			return abortKernelTurn(this.turnAbortControllers, runId);
		});
	}

	/**
	 * A write path changed one of the slow-changing context inputs (tedi, app, skill, workflow, policy pack, organization
	 * row). Bump the org's cache version so the next Home turn re-reads from D1 instead of waiting out the TTL. Called
	 * fire-and-forget by `invalidateKernelContextCache`.
	 */
	async invalidateContextCache(reason: string): Promise<void> {
		return withStore(this.env, this.ctx, async () => {
			const organizationId =
				this.state.organizationId ?? this.ctx.id.name ?? null;
			if (!organizationId) return;
			getKernelContextCache().invalidate(organizationId);
			console.info({
				component: "kernel.context",
				event: "cache_invalidated",
				reason,
			});
		});
	}

	/**
	 * Durable stall watchdog (DO-alarm callback, looked up by name). Force-fails a kernel turn that is still active past
	 * {@link KERNEL_TURN_WATCHDOG_SECONDS} — including a lost planner handoff or an isolate eviction that the in-isolate
	 * abort guards cannot cover (they die with the isolate). Status-guarded so it never touches a turn that already
	 * settled (a watchdog/completion race) and never terminalizes a parked `requires_approval` turn. Fail-soft throughout.
	 */
	async failStuckTurn(payload: {
		runId?: string;
		organizationId?: string;
		conversationId?: string;
	}): Promise<void> {
		return withStore(this.env, this.ctx, async () => {
			const runId = payload?.runId;
			const organizationId = payload?.organizationId;
			if (!runId || !organizationId) return;
			const context = await this.turnContext();
			try {
				const submissionBridge = await loadRuntimeSubmissionBridge();
				const now = new Date().toISOString();
				const updated = await (
					await import("@tedix/db/queries/kernel-do-storage")
				).failActiveKernelRun(context.db, {
					id: runId,
					organizationId,
					progressDetail: KERNEL_TURN_STUCK_DETAIL,
					now,
				});
				if (!updated) return; // already settled — watchdog lost the race
				await submissionBridge.settleKernelSubmission(context.db, {
					runId,
					organizationId,
					conversationId: payload?.conversationId ?? "",
					outcome: "failed",
					error: KERNEL_TURN_STUCK_DETAIL,
				});
				console.warn(
					`[kernel] stall-watchdog failed a stuck turn run=${runId}`,
				);
			} catch (error) {
				console.warn(
					"[kernel] failStuckTurn error",
					runId,
					kernelErrorMessage(error),
				);
			}
		});
	}

	private async afterTurnMaintenance(
		...args: Parameters<typeof kernelRecovery.afterTurnMaintenance>
	): Promise<void> {
		return kernelRecovery.afterTurnMaintenance.call(this, ...args);
	}

	private async ensureReconciliationSchedule(
		...args: Parameters<typeof kernelRecovery.ensureReconciliationSchedule>
	): Promise<void> {
		return kernelRecovery.ensureReconciliationSchedule.call(this, ...args);
	}

	/** Debounce repository hints without delaying them behind the recovery tick. */
	async ensureRequestReconciliation(payload: {
		organizationId: string;
	}): Promise<void> {
		return withStore(this.env, this.ctx, async () => {
			const now = Math.floor(Date.now() / 1000);
			if (
				(await this.listSchedules()).some(
					(schedule) =>
						schedule.callback === "reconcileRequests" &&
						schedule.time > now &&
						schedule.time <= now + 1,
				)
			)
				return;
			await this.schedule(1, "reconcileRequests", payload);
		});
	}

	/** Existing maintenance invokes this independently of turn and execution settlement. */
	async reconcileRequests(payload: {
		organizationId: string;
		deadline?: number;
	}): Promise<number> {
		return withStore(this.env, this.ctx, async () => {
			const { reconcileDueHomeKernelRequests } =
				await import("./request-home-source");
			const { withD1Ledger } = await import("@tedix/db/slow-query");
			// The caller's ledger does not cross the Durable Object RPC boundary.
			return withD1Ledger(
				"kernel-request-reconcile",
				async () =>
					reconcileDueHomeKernelRequests(
						await this.turnContext(),
						payload.organizationId,
						payload.deadline,
					),
				{
					alwaysLog: true,
					analytics: {
						sink: this.env.D1_REQUESTS,
						worker: "tedix-api",
						organizationId: payload.organizationId,
					},
				},
			);
		});
	}

	async reconcileRuns(payload: { organizationId: string }): Promise<void> {
		return kernelRecovery.reconcileRuns.call(this, payload);
	}

	async scheduleWakeAlarm(
		parentConversationId: string,
		childRunId: string,
		childStatus: string,
	): Promise<void> {
		return kernelInboxWake.scheduleWakeAlarm.call(
			this,
			parentConversationId,
			childRunId,
			childStatus,
		);
	}

	private async processInboxWakeConversation(
		...args: Parameters<typeof kernelInboxWake.processInboxWakeConversation>
	): Promise<void> {
		return kernelInboxWake.processInboxWakeConversation.call(this, ...args);
	}

	async alarm(): Promise<void> {
		return kernelInboxWake.alarm.call(this, () => super.alarm());
	}

	async onTurnEnded(conversationId: string): Promise<void> {
		return kernelInboxWake.onTurnEnded.call(this, conversationId);
	}
}
