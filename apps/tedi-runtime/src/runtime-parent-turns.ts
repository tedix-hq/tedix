import { coreQueryDb } from "@tedix/db/core-store/scope";
import { releaseOnExit } from "./rpc-lifetime";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { type HarnessLoopPolicy } from "@tedix/context-core/harness-version";
import type { ArtifactsPushReceipt } from "./artifacts-git";
import type { AgentTediDO } from "./do";
import { isEphemeralSession } from "./ledger-turn-identity";
import {
	type MaintenanceEffectReceipt,
	type MaintenanceEffectResult,
	type ParentMaintenanceTask,
} from "./pi-parent-maintenance";
import type { ParentServiceOperation } from "./pi-parent-service-admission";
import { consumeTelegramTurnStream, PiTelegram } from "./pi-telegram";
import { assertTediChatNotCanceled } from "./pi-recovery";
import type {
	PiStepReceipt,
	PiStepReservation,
} from "./pi-provider-accounting";
import { identityValue } from "./facet-turn-context";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import {
	captureRuntimeParentIdentity,
	resolveRuntimeParentIdentity,
} from "./runtime-parent-identity";
import { resolveGovernedStepCeiling } from "./tedi-governance";
import { selectTelegramMessengerConfig } from "./telegram-config";
import { ownerLocalTelegramChannel } from "./telegram-secret-pilot";
import { isTelegramSecretPilotTarget } from "@tedix/db/utils/telegram-secret-pilot";
import { FINAL_STEP_STOP_RULE } from "./turn-model-selection";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { parentTurnIdentity } from "./parent-turn-identity";
import { parentTurnModels } from "./parent-turn-models";
import { parentTurnAdmission } from "./parent-turn-admission";
import { parentTurnLedger } from "./parent-turn-ledger";

type ActiveTurnBinding = NonNullable<AgentTediDO["activeTurnBinding"]>;

/**
 * Backstop on a GOVERNED step ceiling — not a default turn budget. A chat turn
 * has no step-count stop unless D1 governance stamps a positive
 * `maxIterationsPerTask` (an explicit per-tedi budget); when it does,
 * this bounds it (`resolveGovernedStepCeiling`). An ungoverned or unlimited
 * turn is bounded by wall clock, the daily budget, and per-call compaction
 * (`context-overflow.ts`), and every early stop still ends with the forced
 * tools-off final report (`facet-turn-stop.ts`).
 */
const MAX_CHAT_STEPS = 40;

/**
 * The agent-loop control policy stamped onto the active `HarnessVersion`
 * (`loop_policy` component, via {@link buildHarnessComponents}). Versioning the
 * loop's max-step ceiling + final-step stop rule makes loop behaviour auditable
 * and bump-on-change instead of a buried constant: edit either field and the
 * next `ensureActiveHarnessVersion` bumps the version.
 */
const HARNESS_LOOP_POLICY: HarnessLoopPolicy = {
	maxSteps: MAX_CHAT_STEPS,
	finalStepStop: FINAL_STEP_STOP_RULE,
};

export interface RuntimeParentTurnsHost {
	parentPath: AgentTediDO["parentPath"];
	state: AgentTediDO["state"];
	env: AgentTediDO["env"];
	nativeTelegramConfigKey: AgentTediDO["nativeTelegramConfigKey"];
	nativeTelegramInstance: AgentTediDO["nativeTelegramInstance"];
	parentServiceAdmission: AgentTediDO["parentServiceAdmission"];
	ctx: AgentTediDO["ctx"];
	subAgent: AgentTediDO["subAgent"];
	startFiber: AgentTediDO["startFiber"];
	resolveFiber: AgentTediDO["resolveFiber"];
	streamChatTurn: AgentTediDO["streamChatTurn"];
	activeTurnAborts: AgentTediDO["activeTurnAborts"];
	liveWorkItemSlots: AgentTediDO["liveWorkItemSlots"];
	runtimeConfigCache: AgentTediDO["runtimeConfigCache"];
	activeTurnBinding: AgentTediDO["activeTurnBinding"];
	assertChatTurnActive: AgentTediDO["assertChatTurnActive"];
	runtimeAdmission: AgentTediDO["runtimeAdmission"];
	platformClient: AgentTediDO["platformClient"];
	setState: AgentTediDO["setState"];
	loadTediGovernance: AgentTediDO["loadTediGovernance"];
	ensureIdentity: AgentTediDO["ensureIdentity"];
	maybeReconcileCrons: AgentTediDO["maybeReconcileCrons"];
	name: AgentTediDO["name"];
	resolveIdentityFromD1: AgentTediDO["resolveIdentityFromD1"];
	mcpRuntime: AgentTediDO["mcpRuntime"];
	mcpRuntimeInit: AgentTediDO["mcpRuntimeInit"];
	loadTelegramChannel: AgentTediDO["loadTelegramChannel"];
	modelOverrideForSurface: AgentTediDO["modelOverrideForSurface"];
	ensureModelPolicy: AgentTediDO["ensureModelPolicy"];
	parentServiceRunId: AgentTediDO["parentServiceRunId"];
	imageCleanupJournal: AgentTediDO["imageCleanupJournal"];
	onDailyLogFlush: AgentTediDO["onDailyLogFlush"];
	onCompileDirectives: AgentTediDO["onCompileDirectives"];
	onCompileBrainDigest: AgentTediDO["onCompileBrainDigest"];
	onAuditCorpus: AgentTediDO["onAuditCorpus"];
	onRefreshSkillGuidance: AgentTediDO["onRefreshSkillGuidance"];
	runtimeReceiptHash: AgentTediDO["runtimeReceiptHash"];
	completeRuntimeTurn: AgentTediDO["completeRuntimeTurn"];
	runWorkflow: AgentTediDO["runWorkflow"];
	selfPath: AgentTediDO["selfPath"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	effectiveStepCeiling: AgentTediDO["effectiveStepCeiling"];
	isEphemeralConversation: AgentTediDO["isEphemeralConversation"];
	resolveTurnTelemetry: AgentTediDO["resolveTurnTelemetry"];
	stepEventSequence: AgentTediDO["stepEventSequence"];
	bufferToolStep: AgentTediDO["bufferToolStep"];
	eventOutbox: AgentTediDO["eventOutbox"];
	recordStepEvent: AgentTediDO["recordStepEvent"];
	peekTotalTokens: AgentTediDO["peekTotalTokens"];
	peekPendingToolSteps: AgentTediDO["peekPendingToolSteps"];
	enqueueLedgerOutbox: AgentTediDO["enqueueLedgerOutbox"];
	emitTraceBundleForRun: AgentTediDO["emitTraceBundleForRun"];
	schedule: AgentTediDO["schedule"];
	sessionRepo: AgentTediDO["sessionRepo"];
	messagesForSession: AgentTediDO["messagesForSession"];
	readMessagesForSession: AgentTediDO["readMessagesForSession"];
	readConversationForSession: AgentTediDO["readConversationForSession"];
}

export const runtimeParentTurns = {
	async nativeTelegram(
		this: RuntimeParentTurnsHost,
	): Promise<PiTelegram | null> {
		const { orgId, tediId } = this.state;
		if (
			(!orgId || !tediId) &&
			"TELEGRAM_SECRET_PILOT" in this.env &&
			this.env.TELEGRAM_SECRET_PILOT
		)
			return null;
		const ownerLocal = isTelegramSecretPilotTarget(this.env, orgId, tediId);
		const selected = selectTelegramMessengerConfig(
			ownerLocal
				? await ownerLocalTelegramChannel(
						this.ctx.storage,
						this.env,
						{ orgId, tediId },
						this.state.telegramChannel,
					)
				: (this.state.telegramChannel ?? undefined),
			this.env as { TELEGRAM_WEBHOOK_SECRET?: string },
			this.state.slug || this.state.tediId || "tedi",
		);
		if (!selected) return null;
		const key = `${ownerLocal}|${selected.token}|${selected.userName}|${selected.secretToken}`;
		if (this.nativeTelegramConfigKey === key)
			return this.nativeTelegramInstance;
		this.nativeTelegramInstance = new PiTelegram(
			{
				...this.parentServiceAdmission(),
				storage: this.ctx.storage,
				subAgent: this.subAgent.bind(this),
				startFiber: this.startFiber.bind(this),
				resolveFiber: this.resolveFiber.bind(this),
				turnPolicy: () => this.state.telegramChannel ?? null,
				runTurn: async (turn, onDelta) =>
					consumeTelegramTurnStream(
						await this.streamChatTurn(
							{
								sessionKey: turn.sessionKey,
								text: wrapUntrustedInput(turn.text, "telegram"),
								clientRequestId: turn.operationId,
								durableSubmissionId: turn.operationId,
								messengerMetadata: turn.metadata,
								// A record accepted before trust was decided carries none.
								trust: turn.trust ?? "untrusted",
								trustChannel: "telegram",
								originalUiMessage: {
									id: turn.operationId,
									role: "user",
									parts: [{ type: "text", text: turn.text }],
								},
							},
							turn.operationId,
						),
						onDelta,
					),
			},
			{
				token: selected.token,
				userName: selected.userName,
				secretToken: selected.secretToken ?? "",
				ownerLocal,
			},
		);
		this.nativeTelegramConfigKey = key;
		return this.nativeTelegramInstance;
	},
	/**
	 * Walk the durable fan-out slots breadth first. The stored workflow ID
	 * lets cancellation terminate a child and remove its slot after a restart
	 * clears the live map. Bound the walk by depth and successful terminations.
	 */
	async cascadeCancelFanout(
		this: RuntimeParentTurnsHost,
		rootRunId: string,
		opts: { maxDepth?: number; maxTerminations?: number } = {},
	): Promise<{ terminated: string[] }> {
		const maxDepth = opts.maxDepth ?? 4;
		const maxTerminations = opts.maxTerminations ?? 50;
		const terminated: string[] = [];
		const visited = new Set<string>([rootRunId]);
		let frontier = [rootRunId];
		const workflowBinding = (
			this.env as unknown as {
				CHAT_TURN_WORKFLOW?: {
					get(id: string): Promise<{ terminate(): Promise<void> }>;
				};
			}
		).CHAT_TURN_WORKFLOW;
		try {
			// Read all slots before cancellation starts clearing them.
			const stored = new Map<string, Record<string, unknown>>();
			const pageSize = 200;
			let startAfter: string | undefined;
			for (;;) {
				const page = await this.ctx.storage.list<Record<string, unknown>>({
					prefix: "fanoutslot:",
					startAfter,
					limit: pageSize,
				});
				for (const [key, record] of page) {
					stored.set(key, record);
					startAfter = key;
				}
				if (page.size < pageSize) break;
			}
			for (
				let depth = 0;
				depth < maxDepth &&
				frontier.length > 0 &&
				terminated.length < maxTerminations;
				depth += 1
			) {
				const next: string[] = [];
				for (const parentRunId of frontier) {
					const slotPrefix = `${parentRunId}:fanout:`;
					for (const [slotKey, record] of stored) {
						if (typeof record !== "object" || record === null) continue;
						const slotId = typeof record.id === "string" ? record.id : "";
						if (!slotId.startsWith(slotPrefix)) continue;
						const childRunId =
							typeof record.childRunId === "string" ? record.childRunId : "";
						if (!childRunId || visited.has(childRunId)) continue;
						visited.add(childRunId);
						next.push(childRunId);
						if (terminated.length >= maxTerminations) break;
						// Trip the child's in-flight tool calls too (ties #6→#4).
						this.activeTurnAborts
							.get(childRunId)
							?.abort(new DOMException("parent run cancelled", "AbortError"));
						const childInstanceId =
							this.liveWorkItemSlots.get(childRunId) ??
							(typeof record.workflowInstanceId === "string"
								? record.workflowInstanceId
								: undefined);
						if (childInstanceId && workflowBinding) {
							try {
								const childInstance =
									await workflowBinding.get(childInstanceId);
								using _child = releaseOnExit(childInstance);
								await childInstance.terminate();
								terminated.push(childRunId);
							} catch (err) {
								const msg = err instanceof Error ? err.message : String(err);
								// Already-terminal/absent → treat as settled (same tolerance
								// as the single-hop terminate). Anything else is logged only.
								if (
									!/already|terminated|complete|errored|not found|invalid/i.test(
										msg,
									)
								) {
									console.warn(
										"[isolate.do] cascadeCancelFanout child terminate failed:",
										msg,
									);
								}
							}
							this.liveWorkItemSlots.delete(childRunId);
							await this.ctx.storage.delete(slotKey).catch(() => {});
						}
					}
					if (terminated.length >= maxTerminations) break;
				}
				frontier = next;
			}
		} catch (e) {
			console.warn("[isolate.do] cascadeCancelFanout failed", {
				exception: exceptionTopology(e),
			});
		}
		return { terminated };
	},
	getMaxConcurrentWorkItems(this: RuntimeParentTurnsHost): Promise<number> {
		return this.runtimeConfigCache.getMaxConcurrentWorkItems(
			coreQueryDb(this.env),
			identityValue(this.state.tediId),
		);
	},
	/**
	 * Clear the active turn binding AND unbind the episode trace on its platform
	 * client (P0.2), so out-of-turn brain calls fall back to a per-call id rather
	 * than leaking the finished turn's episode id.
	 *
	 * Pass `expected` (the caller-turn's own binding) to make the clear
	 * identity-guarded: when a concurrent bespoke-loop turn has since rebound
	 * `activeTurnBinding`, the finishing turn must not clobber it — its episode
	 * trace and ledger rows would silently land under the wrong run. `undefined`
	 * keeps the unconditional clear for callers that own the field by
	 * construction (e.g. beforeTurn's no-runtime reset).
	 */
	clearActiveTurn(
		this: RuntimeParentTurnsHost,
		expected?: ActiveTurnBinding | null,
	): void {
		if (expected !== undefined && this.activeTurnBinding !== expected) return;
		this.activeTurnBinding?.platform.setEpisodeTrace(null);
		this.activeTurnBinding = null;
	},
	/**
	 * Facets fence each provider attempt on the live turn. Spend is admitted
	 * per call by the API against the organization's monthly credit pool.
	 */
	async reservePiStep(this: RuntimeParentTurnsHost, input: PiStepReservation) {
		await this.assertChatTurnActive(input.runId);
	},
	/** A receipt still proves the original claim after cancellation. */
	async recordPiStep(this: RuntimeParentTurnsHost, input: PiStepReceipt) {
		const admission = this.runtimeAdmission();
		if (admission) await admission.assertOriginalClaim({ runId: input.runId });
	},
	resolveIdentityFromD1(this: RuntimeParentTurnsHost): Promise<{
		tediId: string;
		orgId: string;
		slug: string;
	} | null> {
		return resolveRuntimeParentIdentity({
			db: coreQueryDb(this.env),
			physicalIdForName: (name) =>
				durableObjectIdFromName(this.env.TEDI_AGENT, this.env, name).toString(),
			capture: () =>
				captureRuntimeParentIdentity({
					ctx: this.ctx,
					agent: this,
					state: this.state,
					configGeneration: this.runtimeConfigCache.generation,
				}),
		});
	},
	...parentTurnIdentity,
	...parentTurnModels,
	/** Public facet gate; cancellation reads must fail closed before inference. */
	async assertChatTurnActive(
		this: RuntimeParentTurnsHost,
		runId: string | null | undefined,
	): Promise<void> {
		await assertTediChatNotCanceled(runId, async (id) => {
			const cancellation = await this.ctx.storage.get<{ reason?: string }>(
				`wfcancel:${id}`,
			);
			if (cancellation?.reason) throw new Error(cancellation.reason);
			return Boolean(cancellation);
		});
		const admission = this.runtimeAdmission();
		if (admission) await admission.assertAcceptedTurn({ runId: runId! });
	},
	/** The finite rollout installs durable custody explicitly; absence never initializes it. */
	async runMaintenanceEffects(
		this: RuntimeParentTurnsHost,
		task: ParentMaintenanceTask,
		operation: ParentServiceOperation,
	): Promise<MaintenanceEffectResult> {
		const identity = {
			operationId: operation.operationId,
			requestHash: operation.requestHash,
			taskId: task,
		};
		const runId = this.parentServiceRunId(operation);
		const key = `tedix:pi:maintenance:effect:${operation.operationId}`;
		const prior = await this.ctx.storage.get<{
			operation: ParentServiceOperation;
			stage: string;
			receipt?: MaintenanceEffectReceipt;
		}>(key);
		if (prior) {
			await this.runtimeAdmission()?.assertOriginalClaim({
				runId,
				input: prior.operation,
			});
			if (JSON.stringify(prior.operation) !== JSON.stringify(operation))
				throw new Error("Maintenance original effect changed");
			if (prior.stage === "acknowledged" && prior.receipt) return prior.receipt;
			// Re-enter only the original admitted task. Each local memory writer records
			// its durable result; Artifacts checks remote blocks after a lost response.
		}
		await this.runtimeAdmission()?.assertAcceptedTurn({
			runId,
			input: operation,
		});
		await this.ctx.storage.put(key, { operation, stage: "running" });
		try {
			let artifactsReceipt: ArtifactsPushReceipt | null = null;
			const persisted = this.ctx.storage.kv.get(
				`memory:maintenance:result:${runId}`,
			);
			if (!persisted)
				switch (task) {
					case "isolate-daily-log-flush": {
						const cleanup = await this.imageCleanupJournal().redrive();
						if (cleanup.failed)
							throw new Error("Maintenance image cleanup is unresolved");
						artifactsReceipt = await this.onDailyLogFlush(runId);
						break;
					}
					case "isolate-directive-compile":
						await this.onCompileDirectives(runId);
						break;
					case "isolate-brain-digest":
						await this.onCompileBrainDigest(runId);
						break;
					case "isolate-corpus-audit":
						await this.onAuditCorpus(runId);
						break;
					case "isolate-skill-guidance-refresh":
						await this.onRefreshSkillGuidance(runId);
						break;
				}
			await this.runtimeAdmission()?.assertOriginalClaim({
				runId,
				input: operation,
			});
			const acknowledgmentId = `${operation.operationId}:effects`;
			const evidence = {
				operation,
				task,
				acknowledgmentId,
				status: "acknowledged",
				artifactsReceipt,
				memoryResult:
					this.ctx.storage.kv.get(`memory:maintenance:result:${runId}`) ?? null,
			};
			const receipt: MaintenanceEffectReceipt = {
				...identity,
				status: "acknowledged",
				acknowledgmentId,
				receiptHash: await this.runtimeReceiptHash(evidence),
			};
			await this.ctx.storage.put(key, {
				operation,
				stage: "acknowledged",
				evidence,
				receipt,
			});
			return receipt;
		} catch (error) {
			await this.ctx.storage.put(key, { operation, stage: "uncertain" });
			logTediRuntimeFailure(
				"tedi.runtime.maintenance_effect_failed",
				error,
				"warn",
				{
					task,
					operationId: operation.operationId,
				},
			);
			return { ...identity, status: "uncertain", reason: "failed" };
		}
	},
	...parentTurnAdmission,
	/**
	 * The turn's step ceiling, or `null` when no step count ends the turn. D1
	 * governance owns it: an explicit per-tedi budget wins, otherwise the plan
	 * entitlement does, bounded by {@link MAX_CHAT_STEPS}; an unlimited or
	 * absent entitlement means no step stop. The active HarnessVersion keeps
	 * only the auditable stop-rule descriptor, so a legacy harness stamped with
	 * the old 10-step default can never become a second configuration store.
	 */
	effectiveStepCeiling(this: RuntimeParentTurnsHost): number | null {
		return resolveGovernedStepCeiling({
			maxIterationsPerTask: this.state.budgets?.maxIterationsPerTask,
			hardMaxSteps: MAX_CHAT_STEPS,
		});
	},
	/**
	 * The loop-policy descriptor stamped onto the HarnessVersion for audit: the
	 * stop rule plus the governed ceiling (or the backstop when ungoverned), so
	 * a change in live entitlement still bumps the version.
	 */
	auditLoopPolicy(this: RuntimeParentTurnsHost): HarnessLoopPolicy {
		return {
			...(this.state.harnessLoopPolicy ?? HARNESS_LOOP_POLICY),
			maxSteps: this.effectiveStepCeiling() ?? MAX_CHAT_STEPS,
		};
	},
	/**
	 * True when the active turn's conversation belongs to an ephemeral
	 * (`__throwaway:` / `__test:`) session. ALL per-turn ledger writes that bind
	 * to `activeTurnBinding` (step.completed telemetry + context.injected
	 * directive/subagent rows) gate on this — parity with the `onLedgerMirror` /
	 * `onBridgeTurn` / `mirrorFailedTurn` gates — so test-harness traffic leaves
	 * no durable ledger trace. conversationId is `${slug}:${sessionKey}`.
	 */
	isEphemeralConversation(
		this: RuntimeParentTurnsHost,
		conversationId: string | null | undefined,
	): boolean {
		if (!conversationId) return false;
		const slug = identityValue(this.state.slug);
		const sessionKey =
			slug && conversationId.startsWith(`${slug}:`)
				? conversationId.slice(slug.length + 1)
				: conversationId;
		return isEphemeralSession(sessionKey);
	},
	...parentTurnLedger,
};
