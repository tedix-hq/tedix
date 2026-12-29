import {
	isBlindVerificationSession,
	isEphemeralSessionKey,
	isWorkflowSynthesisSession,
} from "@tedix/api-contract/utils/runtime-identity";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import { billingPolicyDeniedWorkflowResult } from "./billing-policy-denial";
import { readTurnCredits } from "./billing-usage-client";
import type {
	ChatTurnParams,
	FacetWorkflowTurnInput,
	FacetWorkflowTurnResult,
} from "./chat-turn-input";
import { ComputerWorkflowContinuation } from "./computer-workflow-continuation";
import { hasPendingComputerExecutions } from "./computer-workflow-segment";
import {
	activeBudgetPause,
	claimBudgetStopLog,
	CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
	isMonthlyLimitPause,
	liftInactiveEntitlementPause,
	recordBudgetPause,
} from "./cron-budget-control";
import { withDelegatedWorkLease } from "./delegated-work-lease";
import {
	type FacetBudgetStopOrigin,
	isBillingBudgetStop,
	logTediFacetBillingBudgetStop,
	logTediFacetBudgetPaused,
} from "./facet-budget-log";
import { facetTurnBudgetClass } from "./inference-guardrails";
import { tediLogRef, turnTriggerKind } from "./turn-trigger";
import {
	RUN_TERMINAL_RESULT,
	workflowRunIsTerminal,
	withWorkflowTurnLiveness,
} from "./workflow-run-liveness";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { isMemoryReflectionSession } from "./tedi-memory-tools";
import { markTurnStartFailure } from "./turn-start-failure";

/**
 * Log a turn a budget refused. A person's turn always logs
 * `tedi.facet.budget_stopped`; turns no person started log it at most once
 * per tedi per hour, overlapping wakes included, and `budget_paused` after.
 */
function logBudgetRefusal(
	kv: SyncKvStorage,
	error: unknown,
	origin: FacetBudgetStopOrigin,
): void {
	const denied = billingPolicyDeniedWorkflowResult(error);
	if (!denied || !isBillingBudgetStop(denied.billingCode)) return;
	const now = Date.now();
	if (origin.trigger === "person" || claimBudgetStopLog(kv, now)) {
		logTediFacetBillingBudgetStop("conversation", denied.billingCode, origin);
		return;
	}
	const pause = activeBudgetPause(kv, now);
	logTediFacetBudgetPaused(
		origin,
		denied.billingCode,
		pause ? new Date(pause.resetAtMs).toISOString() : null,
	);
}

export const facetWorkflowDispatch = {
	/**
	 * The durable turn — the ChatTurnWorkflow's single
	 * execution step for MCP, inject, and delegated work (per-conversation
	 * Pi facet, parent-owned tools via the
	 * per-runId proxy registry, AE `facet_turn` metrics with surface "mcp") and
	 * settles through `commitAssistantTurn` (keyed assistant append, AWAITED
	 * ledger mirror — the kernel-visible run lifecycle delegated turns depend
	 * on — memory effects, final `assistant.done` broadcast).
	 *
	 * Idempotency contract (the workflow step re-drives this on eviction /
	 * deploy collision):
	 *   1. Settled fast-path: the `{runId}:2` assistant row returns immediately
	 *      (redelivery / resume after settlement) — no double turn.
	 *   2. The `{runId}:0` user append is INSERT-OR-IGNORE keyed.
	 *   3. Overlapping retries wait for this run, then re-read its durable result.
	 *      After an isolate reset, recovery still uses the same durable keys.
	 *
	 * A turn error THROWS: the
	 * durable re-drive IS the retry mechanism, and terminal exhaustion seals
	 * the run `failed` via `onWorkflowError` → `mirrorWorkflowFailure`.
	 *
	 * Untrusted-input rule: plain MCP `run_tedi_turn` turns are wrapped.
	 * Home-supervised delegated turns (`workItemId` /
	 * `homeRunId` present) and authenticated instructions loaded from a persisted
	 * cron schedule carry their work order verbatim. The cron provenance is set
	 * only by `onCronFire`, never from an inbound message.
	 */
	async runFacetWorkflowTurn(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput,
	): Promise<FacetWorkflowTurnResult> {
		return this.facetWorkflowTurns.run(input.runId, () =>
			this.keepAliveWhile(async () => {
				await this.ensureIdentity();
				const readSettled = () =>
					this.sessionRepo.findTurnByIdempotencyKey(
						input.sessionKey,
						deriveIdempotencyKey(input.runId, "assistant"),
					);
				const dispatched = await this.ctx.storage.get<{
					params: ChatTurnParams;
					id: string;
				}>(`runtime-admission-workflow:${input.runId}`);
				if (dispatched) {
					const {
						computerContinuation: _continuation,
						workflowInstanceId,
						...originalInput
					} = input;
					if (!workflowInstanceId || workflowInstanceId !== dispatched.id)
						throw markTurnStartFailure(
							new Error(
								"Native workflow instance changed from admitted dispatch",
							),
						);
					if (
						JSON.stringify(originalInput) !== JSON.stringify(dispatched.params)
					)
						throw markTurnStartFailure(
							new Error("Native workflow input changed from admitted dispatch"),
						);
				} else if (input.workflowInstanceId) {
					throw markTurnStartFailure(
						new Error("Native workflow admitted dispatch is missing"),
					);
				}
				const checkLedger =
					input.workflowInstanceId && !isEphemeralSessionKey(input.sessionKey);
				const platform = checkLedger ? await this.getPlatformClient() : null;
				const terminal = checkLedger
					? workflowRunIsTerminal(platform, input.runId, input.userTs)
					: null;
				terminal?.catch(() => undefined);
				// A chat turn prepares its context while the ledger answers and reads
				// the answer before it calls the model. Every other turn can act
				// during preparation, so it waits here.
				const checkBeforeModel =
					!input.workItemId &&
					!input.homeRunId &&
					!input.evaluation &&
					!isBlindVerificationSession(input.sessionKey) &&
					!isWorkflowSynthesisSession(input.sessionKey);
				if (!checkBeforeModel && (await terminal))
					return { ...RUN_TERMINAL_RESULT };
				const settled = readSettled();
				if (settled) {
					return {
						text: settled.content,
						stopReason: "settled",
						toolCalls: [],
						...(settled.modelIdentity
							? { modelIdentity: settled.modelIdentity }
							: {}),
					};
				}
				if (dispatched) await this.assertChatTurnActive(input.runId);
				else {
					await this.acceptRuntimeTurn(input.runId, input.sessionKey, {
						...input,
						computerContinuation: undefined,
					});
				}
				const origin = {
					trigger: turnTriggerKind(input),
					tediRef: tediLogRef(this.state.tediId),
				};
				let ownModelRef: string | undefined;
				if (origin.trigger !== "person") {
					const kv = this.ctx.storage.kv;
					const pause = activeBudgetPause(kv, Date.now());
					const { orgId, tediId } = this.state;
					let credits: Awaited<ReturnType<typeof readTurnCredits>> = null;
					if (
						this.env.API_SERVICE &&
						orgId &&
						tediId &&
						(!pause || isMonthlyLimitPause(pause))
					) {
						let modelRef: string | undefined;
						if (
							!input.evaluation &&
							!input.executionRestriction &&
							!isBlindVerificationSession(input.sessionKey) &&
							!isWorkflowSynthesisSession(input.sessionKey)
						) {
							await this.ensureModelPolicy();
							modelRef =
								facetTurnBudgetClass(input) === "maintenance_cycle"
									? this.modelOverrideForSurface("cron")?.modelRef
									: (input.turnModel?.modelRef ??
										this.modelOverrideForSurface("chat")?.modelRef);
						}
						credits = await readTurnCredits(this.env, {
							organizationId: orgId,
							tediId,
							modelRef,
						});
						if (credits === "own_model_only") ownModelRef = modelRef;
					}
					if (pause && credits === "allowed")
						kv.delete(CRON_BUDGET_SUPPRESSION_STORAGE_KEY);
					const refusal =
						credits instanceof Error
							? credits
							: pause && credits !== "allowed" && !ownModelRef
								? new Error(
										`Paused until ${new Date(pause.resetAtMs).toISOString()} after ${pause.reason}`,
									)
								: null;
					if (refusal) {
						if (await terminal) return { ...RUN_TERMINAL_RESULT };
						recordBudgetPause(kv, refusal, Date.now());
						logBudgetRefusal(kv, refusal, origin);
						throw refusal;
					}
				}
				const computer =
					input.workItemId && input.homeRunId
						? new ComputerWorkflowContinuation(this.ctx.storage)
						: null;
				try {
					const result = await withDelegatedWorkLease<FacetWorkflowTurnResult>(
						input,
						{
							storage: this.ctx.storage,
							getClient: () => this.getPlatformClient(),
							tediId: this.state.tediId,
							isSettled: () => Boolean(readSettled()),
							assertActive: () => this.assertChatTurnActive(input.runId),
							arm: () => this.armDelegatedWorkLeaseRenewal(input.runId),
							requireActiveAttempt:
								(input.computerContinuation ?? 0) > 0 ||
								Boolean(computer && (await computer.hasExecutions(input))),
							keepRenewal: (result) =>
								hasPendingComputerExecutions(result) ||
								(result as FacetWorkflowTurnResult).stopReason ===
									"turn_deferred",
						},
						() =>
							this.facetTurnAdmission.run(
								input.runId,
								async () => {
									const prepared = await computer?.prepare(
										input,
										this.facetComputerReadDeps(input),
									);
									if (prepared?.cached)
										return this.commitFacetWorkflowSegment(
											input,
											prepared.cached,
										);
									const run = () =>
										this.runFacetWorkflowTurnImpl(
											input,
											prepared?.completionText,
											ownModelRef,
											checkBeforeModel ? terminal : null,
										);
									return platform
										? withWorkflowTurnLiveness(
												input,
												platform,
												this.state.tediId!,
												run,
											)
										: run();
								},
								// A member's own request (chat message, picked tedi, or a
								// session acting for them) may use the overflow slot. A task
								// Home handed over also goes before waiting scheduled turns,
								// but only within the ordinary slots.
								// So does a long turn: its caller waits, but it must not
								// keep a chat message out of the overflow slot for an hour.
								{
									direct:
										input.queueLane === "direct" ||
										(origin.trigger === "person" &&
											!input.delegationBudget?.closing),
									person:
										Boolean(input.delegationBudget?.closing) ||
										input.personalRequest === true ||
										input.queueLane === "person" ||
										Boolean(input.personChatConversationId) ||
										Boolean(input.workItemId && input.homeRunId),
									memory: isMemoryReflectionSession(input.sessionKey),
								},
							),
					);
					if (origin.trigger === "person")
						liftInactiveEntitlementPause(this.ctx.storage.kv, Date.now());
					return result;
				} catch (error) {
					recordBudgetPause(this.ctx.storage.kv, error, Date.now());
					logBudgetRefusal(this.ctx.storage.kv, error, origin);
					throw error;
				}
			}),
		);
	},
};
