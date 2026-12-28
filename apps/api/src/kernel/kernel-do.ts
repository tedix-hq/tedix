/** Org-scoped durable kernel execution, reconciliation, progress and wake recovery. */
// Database queries, context, and their consumers load inside async operations.
// A static import here evaluates the full D1 schema on every Worker startup.
import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import { type KernelAsyncDispatch, withStore } from "./kernel-execution";
import { kernelInboxWake } from "./kernel-inbox-wake";
import { kernelRecovery } from "./kernel-recovery";
import { kernelTurn, type KernelPlannerStepInput } from "./kernel-process-turn";
import {
	blockedDescendantsHost,
	processBlockedDescendantAlarm,
	mirrorChildApprovalBlocked,
	clearChildApprovalBlocked,
} from "./kernel-blocked-descendants";
import type { KernelHistoryCheckpoint } from "../rpc/routers/kernel/context-compaction-checkpoint";
import { AIChatAgent } from "@cloudflare/ai-chat";

import { getKernelContextCache } from "./context-cache";
import { type HomeInventorySnapshot } from "./inventory-snapshot";

import type { BaseContext } from "../rpc/context";
import type { KernelTurnWorkResult } from "../rpc/routers/kernel/turn-work";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";
import { ensureKernelWakeSchedule } from "./kernel-wake-schedule";

import { createTurnContextLoader } from "./kernel-lazy";
import { INITIAL_KERNEL_STATE, type KernelState } from "./kernel-state";
import { abortKernelTurn } from "./turn-abort";
import { HomeRunSteering } from "./run-steering";
import type { RuntimeRunSteeringInput } from "@tedix/api-contract/schemas/kernel-run-control";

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

	override async onStart(): Promise<void> {
		return kernelRecovery.onStart.call(this);
	}

	/** Read-only operator RPC; see `billing-answer-census.ts`. */
	billingReadCounts(from?: BillingReadPosition) {
		return countBillingReads(this.ctx.storage, from);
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
					await import("@tedix/db/queries/kernel-run-reads");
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

	private readonly turnContextModule = createTurnContextLoader();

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

	async processTurn(
		input: KernelTurnWorkInput,
	): Promise<KernelTurnWorkResult | KernelAsyncDispatch> {
		return kernelTurn.processTurn.call(this, input);
	}

	private async armTurnWatchdog(
		...args: Parameters<typeof kernelTurn.armTurnWatchdog>
	): Promise<string | undefined> {
		return kernelTurn.armTurnWatchdog.call(this, ...args);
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

	async runPlannerStep(
		input: KernelPlannerStepInput,
		/** `processTurn` entry clock: splits enqueue→work into edge→DO and DO→work. */
		enteredAtMs?: number,
	): Promise<KernelTurnWorkResult> {
		return kernelTurn.runPlannerStep.call(this, input, enteredAtMs);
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
	 * `processTurn`. Fail-soft by
	 * construction: a runId with no live controller (turn already settled, never ran on this isolate, or ran on a
	 * since-evicted isolate) is a normal no-op, not an error — the caller must never fail the cancel RPC over this.
	 * Returns whether a live controller was actually aborted, for logging/observability only.
	 */
	async cancelTurn(runId: string): Promise<boolean> {
		return withStore(this.env, this.ctx, async () => {
			this.runSteering.release(runId);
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

	async failStuckTurn(payload: {
		runId?: string;
		organizationId?: string;
		conversationId?: string;
	}): Promise<void> {
		return kernelRecovery.failStuckTurn.call(this, payload);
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

	async ensureRequestReconciliation(payload: {
		organizationId: string;
	}): Promise<void> {
		return kernelRecovery.ensureRequestReconciliation.call(this, payload);
	}

	async reconcileRequests(payload: {
		organizationId: string;
		deadline?: number;
	}): Promise<number> {
		return kernelRecovery.reconcileRequests.call(this, payload);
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
