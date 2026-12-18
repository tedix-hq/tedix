import {
	workflowRunIsTerminal,
	withWorkflowTurnLiveness,
} from "./workflow-run-liveness";
import {
	isBlindVerificationSession,
	isEphemeralSessionKey,
	isWorkflowSynthesisSession,
} from "@tedix/api-contract/utils/runtime-identity";
import { type TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-repo";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	canWaitWithoutAssistant,
	type ComputerContinuationReadDeps,
	ComputerWorkflowContinuation,
	type ComputerWorkflowSegmentResult,
	hasPendingComputerExecutions,
	observeComputerWorkflowProgress,
} from "./computer-workflow-continuation";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { type FacetBudgetStopReason } from "./conversation-facet";
import {
	activeBudgetPause,
	claimBudgetStopLog,
	CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
	isMonthlyLimitPause,
	liftInactiveEntitlementPause,
	recordBudgetPause,
} from "./cron-budget-control";
import {
	billingPolicyDeniedWorkflowResult,
	readTurnCredits,
} from "./billing-reservation-client";
import { cronFacetToolSurface } from "./cron-tool-surface";
import { cronTurnMaxSteps, facetTurnFailureReason } from "./cron-turn-outcome";
import { isDurableObjectTurnResetError } from "./durable-object-recovery";
import {
	type FacetWorkflowTurnInput,
	type FacetWorkflowTurnResult,
	observeDelegatedWorkLeaseWorkflow,
	renewDelegatedWorkLease,
	scheduleDelegatedWorkLeaseRenewal,
	validateDelegatedWorkLeaseWorkflow,
	withDelegatedWorkLease,
} from "./delegated-work-lease";
import { isStateChangeSession } from "./cognitive-addenda";
import {
	commitmentWakeMaxSteps,
	facetTurnBudgetClass,
} from "./inference-guardrails";
import { mcpTurnSurfaceTrust } from "./mcp-caller-trust";
import { facetToolCallOutcomes, type FacetTurnUsage } from "./step-telemetry";
import { trustedTurnMemoryEffects } from "./turn-trust";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { unknownRecord } from "./facet-turn-context";
import {
	type FacetBudgetStopOrigin,
	isBillingBudgetStop,
	logTediFacetBillingBudgetStop,
	logTediFacetBudgetPaused,
} from "./runtime-failure-log";
import { tediLogRef, turnTriggerKind } from "./turn-trigger";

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

/**
 * Effective ceiling for a wake turn: the smaller of the governed ceiling and
 * {@link WAKE_TURN_MAX_STEPS}, so a policy that already stamps something
 * tighter is never RAISED (same contract as {@link cronTurnMaxSteps}). An
 * ungoverned (`null`) ceiling still gets the wake cap: the single durable
 * Workflow step must stay inside Cloudflare's 10-minute wall clock.
 */
function wakeTurnMaxSteps(policyMaxSteps: number | null): number {
	return Math.min(policyMaxSteps ?? WAKE_TURN_MAX_STEPS, WAKE_TURN_MAX_STEPS);
}

/**
 * Step ceiling for an assignment-wake turn — the durable turn a tedi runs when
 * the board hands it an assigned Work Item.
 *
 * A wake arrives with `trustedInstructionOrigin: "cron"` purely to select the
 * background budget lane, which used to also buy it the maintenance cycle's
 * 4-round cap ({@link CRON_TURN_MAX_STEPS}). Four rounds minus the reserved
 * tool-free final round leaves three for claim + read + edit + validate +
 * settle, so settlement was structurally the first thing sacrificed. This
 * ceiling is deliberately between the two: enough rounds to do a unit of work
 * and still call `work_item_release`, while keeping the single durable
 * Workflow step well inside Cloudflare's 10-minute wall clock (the failure
 * that motivated the cron cap in the first place).
 */
const WAKE_TURN_MAX_STEPS = 12;

export const facetWorkflowTurns = {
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
						throw new Error(
							"Native workflow instance changed from admitted dispatch",
						);
					if (
						JSON.stringify(originalInput) !== JSON.stringify(dispatched.params)
					)
						throw new Error(
							"Native workflow input changed from admitted dispatch",
						);
				} else if (input.workflowInstanceId) {
					throw new Error("Native workflow admitted dispatch is missing");
				}
				const checkLedger =
					input.workflowInstanceId && !isEphemeralSessionKey(input.sessionKey);
				const platform = checkLedger ? await this.getPlatformClient() : null;
				if (
					checkLedger &&
					(await workflowRunIsTerminal(platform, input.runId, input.userTs))
				) {
					return { text: "", stopReason: "run_terminal", toolCalls: [] };
				}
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
				// While a monthly limit refuses this tedi, a turn no person started
				// ends here with the same credits-used-up answer, before a facet
				// opens or a model call is reserved: on the organization's
				// credits, which every tedi shares, then on this tedi's pause. A
				// monthly-limit pause lifts as soon as the check finds credits
				// restored, so a usage reset or top-up takes effect at once.
				if (origin.trigger !== "person") {
					const kv = this.ctx.storage.kv;
					const pause = activeBudgetPause(kv, Date.now());
					const credits =
						this.state.orgId &&
						this.state.tediId &&
						(!pause || isMonthlyLimitPause(pause))
							? await readTurnCredits(this.env, {
									organizationId: this.state.orgId,
									tediId: this.state.tediId,
								})
							: null;
					if (pause && credits === "allowed")
						kv.delete(CRON_BUDGET_SUPPRESSION_STORAGE_KEY);
					const refusal =
						credits instanceof Error
							? credits
							: pause && credits !== "allowed"
								? new Error(
										`Paused until ${new Date(pause.resetAtMs).toISOString()} after ${pause.reason}`,
									)
								: null;
					if (refusal) {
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
								{
									direct: origin.trigger === "person",
									person:
										input.personalRequest === true ||
										Boolean(input.personChatConversationId) ||
										Boolean(input.workItemId && input.homeRunId),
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
	/**
	 * Arm the durable renewal of this run's Work Attempt.
	 *
	 * The ordinary schedule this DO already uses for Workflow terminality and
	 * detached commands, for the same reason: a timer in the isolate dies with
	 * the isolate, and a delegated turn that goes quiet across an eviction used
	 * to lose its Work authority permanently.
	 */
	async armDelegatedWorkLeaseRenewal(
		this: RuntimeFacetTurnsHost,
		runId: string,
	): Promise<void> {
		await scheduleDelegatedWorkLeaseRenewal(
			runId,
			this.scheduleEvery.bind(this),
		);
	},
	/** The SDK recurs after callback completion; stop the interval when no lease is owed. */
	async onDelegatedWorkLeaseRenewal(
		this: RuntimeFacetTurnsHost,
		input: { runId: string },
		schedule?: { id: string },
	): Promise<void> {
		const retained = await renewDelegatedWorkLease(input.runId, {
			storage: this.ctx.storage,
			getClient: () => this.getPlatformClient(),
			isSettled: (record) =>
				Boolean(
					this.sessionRepo.findTurnByIdempotencyKey(
						record.sessionKey,
						deriveIdempotencyKey(record.runId, "assistant"),
					),
				),
			validateWorkflow: (record) =>
				validateDelegatedWorkLeaseWorkflow(record, {
					storage: this.ctx.storage,
				}),
			observeWorkflow: (record) =>
				observeDelegatedWorkLeaseWorkflow(record, {
					storage: this.ctx.storage,
					reconcile: (workflowInstanceId) =>
						this.reconcileChatWorkflowTerminal({
							workflowInstanceId,
							attempt: 0,
							renewal: true,
						}),
				}),
			assertActive: (runId) => this.assertChatTurnActive(runId),
			cancel: (runId, reason) => this.recordWorkflowCancellation(runId, reason),
			rearm: () => this.armDelegatedWorkLeaseRenewal(input.runId),
		});
		if (!retained && schedule) await this.cancelSchedule(schedule.id);
	},
	facetComputerReadDeps(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput,
	): ComputerContinuationReadDeps {
		const scope = computerWorkspaceScope(input);
		return {
			selected: async () => ({
				environment: await this.computerEnvironment(scope, input).selected(),
				ownerRunId: await this.ctx.storage.get<string>(
					`computer-environment:${this.computerWorkspace(scope).id}:owner`,
				),
			}),
			read: async (record) =>
				unknownRecord(
					await this.readWorkstationJobTool(
						{ ...record.environment, jobId: record.executionId },
						input,
					),
				) ?? {},
		};
	},
	/** Workflow polling is observation under the original, still-live Attempt. */
	async readFacetComputerExecutions(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput & { executionIds: string[] },
	): Promise<{ ready: boolean; retryAfterSeconds: number }> {
		return this.keepAliveWhile(async () => {
			await this.ensureIdentity();
			if (!input.workItemId || !input.homeRunId)
				throw new Error(
					"computer_continuation_failed: missing delegated identity",
				);
			return observeComputerWorkflowProgress(input, {
				tediId: this.state.tediId,
				sequence: () => this.stepEventSequence.next(),
				publish: (event) => this.eventOutbox.publish(event),
				read: (observationStarted) =>
					withDelegatedWorkLease(
						input,
						{
							storage: this.ctx.storage,
							getClient: () => this.getPlatformClient(),
							tediId: this.state.tediId,
							isSettled: () => false,
							assertActive: () => this.assertChatTurnActive(input.runId),
							arm: () => this.armDelegatedWorkLeaseRenewal(input.runId),
							requireActiveAttempt: true,
							keepRenewal: () => true,
						},
						() =>
							new ComputerWorkflowContinuation(this.ctx.storage).read(input, {
								...this.facetComputerReadDeps(input),
								observationStarted,
							}),
					),
			});
		});
	},
	/** Only a final segment gets the canonical assistant row and terminal ledger. */
	async commitFacetWorkflowSegment(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput & { dailyLog?: boolean },
		result: ComputerWorkflowSegmentResult,
	): Promise<FacetWorkflowTurnResult> {
		const commit = async (segment: ComputerWorkflowSegmentResult) => {
			await this.commitAssistantTurn({
				...input,
				assistantText: segment.text,
				stopReason: segment.stopReason,
				toolCalls: segment.toolCalls,
				suppressMemoryEffects: segment.suppressMemoryEffects,
				facetUsage: segment.facetUsage,
				...(segment.modelIdentity && !segment.suppressMemoryEffects
					? { modelIdentity: segment.modelIdentity }
					: {}),
			});
		};
		const segment =
			input.workItemId && input.homeRunId
				? await new ComputerWorkflowContinuation(this.ctx.storage).settle(
						input,
						result,
						commit,
					)
				: (await commit(result), result);
		return {
			text: segment.text,
			stopReason: segment.stopReason,
			toolCalls: segment.toolCalls,
			...(segment.pendingComputerExecutions
				? { pendingComputerExecutions: segment.pendingComputerExecutions }
				: {}),
		};
	},
	async runFacetWorkflowTurnImpl(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput,
		completionText?: string,
	): Promise<FacetWorkflowTurnResult> {
		await this.ensureIdentity();
		if (!isBlindVerificationSession(input.sessionKey)) {
			await this.ensureModelPolicy();
		}

		this.logDanglingTurnIfAny(input.sessionKey, "facetWorkflowTurn");

		// (2) Idempotent user append keyed `{runId}:0` (INSERT-OR-IGNORE).
		await this.sessionHarness.appendTurn(
			input.sessionKey,
			{
				role: "user",
				content: input.userText,
				sessionKey: input.sessionKey,
				ts: input.userTs,
			},
			deriveIdempotencyKey(input.runId, "user"),
		);

		// Blind evidence turns must stay on the dedicated, tool-free judge facet
		// even when `run_tedi_turn` is wrapped in ChatTurnWorkflow. The durable
		// cutover previously fell through to prepareMcpFacetTurn + ConversationFacet,
		// silently exposing the general tool surface and bypassing the pinned judge
		// model. Settle through the shared commit path so model identity survives
		// workflow completion, eviction, and idempotent redelivery.
		if (isBlindVerificationSession(input.sessionKey)) {
			const judge = await this.runJudgeFacetTurn({
				runId: input.runId,
				...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
				sessionKey: input.sessionKey,
				guardedUserText: wrapUntrustedInput(input.userText, "mcp"),
				userTs: input.userTs,
			});
			if (judge.turnError) throw new Error(judge.turnError);
			const assistantText = judge.assistantText.trim();
			if (!assistantText) throw new Error("empty_assistant_message");
			if (!judge.modelIdentity) {
				throw new Error("judge turn completed without model identity");
			}
			await this.commitAssistantTurn({
				sessionKey: input.sessionKey,
				runId: input.runId,
				traceId: input.traceId,
				conversationId: input.conversationId,
				userTs: input.userTs,
				userText: input.userText,
				assistantText,
				stopReason: "stop",
				toolCalls: [],
				clientRequestId: input.clientRequestId,
				learningMode: input.learningMode,
				modelIdentity: judge.modelIdentity,
			});
			return {
				text: assistantText,
				stopReason: "stop",
				toolCalls: [],
				modelIdentity: judge.modelIdentity,
			};
		}

		if (input.evaluation || isWorkflowSynthesisSession(input.sessionKey)) {
			const synthesis = await this.runSynthesisFacetTurn({
				evaluation: input.evaluation,
				...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
				sessionKey: input.sessionKey,
				guardedUserText: wrapUntrustedInput(input.userText, "mcp"),
				runId: input.runId,
			});
			if (synthesis.turnError) throw new Error(synthesis.turnError);
			const assistantText = synthesis.assistantText.trim();
			if (!assistantText) throw new Error("empty_assistant_message");
			await this.commitAssistantTurn({
				sessionKey: input.sessionKey,
				runId: input.runId,
				traceId: input.traceId,
				conversationId: input.conversationId,
				userTs: input.userTs,
				userText: input.userText,
				assistantText,
				stopReason: "stop",
				toolCalls: [],
				clientRequestId: input.clientRequestId,
				learningMode: input.learningMode,
				...(synthesis.usage ? { facetUsage: synthesis.usage } : {}),
				modelIdentity: synthesis.modelIdentity,
			});
			return {
				text: assistantText,
				stopReason: "stop",
				toolCalls: [],
				modelIdentity: synthesis.modelIdentity,
			};
		}

		const modelUserText = completionText
			? `${input.userText}\n\n${completionText}`
			: input.userText;
		const trust = mcpTurnSurfaceTrust(input);
		const setup = await this.prepareMcpFacetTurn({
			noFunds: input.noFunds,
			executionRestriction: input.executionRestriction,
			sessionKey: input.sessionKey,
			userMessage: modelUserText,
			trust,
			conversationId: input.conversationId,
			runId: input.runId,
			traceId: input.traceId,
			workItemId: input.workItemId,
			homeRunId: input.homeRunId,
			personChatConversationId: input.personChatConversationId,
			homeConversationId: input.homeConversationId,
			actingUserId: input.actingUserId,
			homeWorkOrder: input.homeWorkOrder,
			taskReference: input.taskReference,
			trustedInstructionOrigin: input.trustedInstructionOrigin,
			personalRequest: input.personalRequest,
			executionSurface: input.executionSurface,
			repositoryMode: input.repositoryMode,
			authorityEnvelope: input.authorityEnvelope,
			capabilityPlan: input.capabilityPlan,
			authorityMode: input.authorityMode,
			operatorConsent: input.operatorConsent,
		});
		const isCronTurn = input.trustedInstructionOrigin === "cron";
		const budgetClass = facetTurnBudgetClass(input);
		const isWakeTurn = budgetClass === "wake";
		const isMaintenanceCycle = budgetClass === "maintenance_cycle";
		const isComputerExecutionWake =
			input.trustedInstructionOrigin === "computer_execution";
		const isTrustedInstruction =
			!isComputerExecutionWake &&
			(Boolean(input.workItemId || input.homeRunId) ||
				input.trustedInstructionOrigin === "cron");
		// The runtime authored the completion notification, not the command output
		// embedded in it. Fence the entire wake so stdout/stderr cannot impersonate
		// an operator instruction while its execution metadata remains available.
		const guardedUserText = isTrustedInstruction
			? modelUserText
			: wrapUntrustedInput(
					modelUserText,
					isComputerExecutionWake ? "computer_execution" : "mcp",
				);

		if (setup.turnBinding) this.activeTurnBinding = setup.turnBinding;
		let facetTurn: {
			assistantText: string;
			turnError: string | null;
			modelIdentity?: TediSessionModelIdentity;
			usage?: FacetTurnUsage;
			stopReason?: FacetBudgetStopReason;
		};
		try {
			facetTurn = await this.runConversationFacetTurn({
				// Source notifications rebuild from canonical state, not earlier wakes.
				// A command continuation still needs the transcript of its current run.
				freshHistory:
					isCronTurn ||
					(isStateChangeSession(input.sessionKey) &&
						!input.computerContinuation),
				// A scheduled maintenance cycle has no member behind it.
				...(input.actingUserId && !isCronTurn
					? { actingUserId: input.actingUserId }
					: {}),
				durableSubmissionId: `${input.runId}:segment:${input.computerContinuation ?? 0}`,
				executionRestriction: input.executionRestriction,
				guardedUserText,
				...(input.imageRefs?.length ? { imageRefs: input.imageRefs } : {}),
				...(input.workItemId ? { workItemId: input.workItemId } : {}),
				...(input.gatewayAttributionRunId
					? { gatewayAttributionRunId: input.gatewayAttributionRunId }
					: {}),
				// (c) TIMEOUT: a cron cognitive cycle runs as ONE durable Workflow step
				// bounded by Cloudflare's 10-minute wall clock. The interactive step
				// ceiling (40) let the heavy consolidation / grounding-review Code Mode
				// loop iterate long enough to blow it (`Execution timed out after
				// 600000ms` → lastSuccess:false). Cron turns run under a tighter round
				// cap so no single durable step exceeds the limit; the cron deliverable
				// is bounded tool work + ledger stamps, not exhaustive iteration.
				maxSteps: isMaintenanceCycle
					? cronTurnMaxSteps(this.effectiveStepCeiling())
					: isWakeTurn
						? wakeTurnMaxSteps(this.effectiveStepCeiling())
						: commitmentWakeMaxSteps(
								input.sessionKey,
								this.effectiveStepCeiling(),
							),
				// The cheap cron model belongs to the MAINTENANCE cycle only. A wake
				// turn is real Work Item execution (repo, workspace, browser) on the
				// background lane — cheapening it re-creates the zero-evidence wakes
				// the wake/maintenance split exists to prevent.
				modelSurface: isMaintenanceCycle ? "cron" : "chat",
				...(input.turnModel && !isMaintenanceCycle
					? { turnModel: input.turnModel }
					: {}),
				runId: input.runId,
				sessionKey: input.sessionKey,
				surface: "mcp",
				system: setup.system,
				...(setup.stableSystemPrefix
					? { stableSystemPrefix: setup.stableSystemPrefix }
					: {}),
				tools: isMaintenanceCycle
					? cronFacetToolSurface(setup.tools)
					: setup.tools,
				authorityEnvelope: input.authorityEnvelope,
				authorityMode: input.authorityMode,
				delegated: Boolean(input.workItemId && input.homeRunId),
				delegationBudget: input.delegationBudget,
				userTs: input.userTs,
			});
		} finally {
			try {
				this.mcpRuntime?.clearTurn();
			} catch {
				/* defensive */
			}
			if (this.activeTurnBinding === setup.turnBinding) {
				this.clearActiveTurn();
			}
		}

		// Leave the original continuation unsettled so the Workflow can re-enter it.
		if (
			facetTurn.turnError &&
			isDurableObjectTurnResetError(facetTurn.turnError)
		)
			throw new Error(facetTurn.turnError);
		const assistantText = facetTurn.assistantText.trim();
		// Maintenance delivers tool effects, so missing prose alone is success.
		// Fail-soft tool errors never reach turnError; inspect the durable tool
		// buffer to keep failed maintenance from sealing success. Work Item
		// reviews retain their independent verdict instead of replaying rejected
		// evidence as failed maintenance. Work wakes and user turns still require
		// prose, and genuine stream failures retain bounded recovery.
		const pendingComputer = Boolean(
			input.workItemId &&
			input.homeRunId &&
			(await new ComputerWorkflowContinuation(this.ctx.storage).hasExecutions(
				input,
			)),
		);
		const failureReason = facetTurnFailureReason({
			turnError: facetTurn.turnError,
			assistantText:
				assistantText ||
				(canWaitWithoutAssistant({
					failureReason: "empty_assistant_message",
					turnError: facetTurn.turnError,
					pendingComputer,
				})
					? "Waiting for the existing native command."
					: ""),
			isCronTurn: isMaintenanceCycle,
			workItemId: input.workItemId,
			hadToolError: isMaintenanceCycle
				? this.runHadFacetToolError(input.runId)
				: false,
		});
		if (failureReason) {
			// Workflow classifies deterministic failures before retrying transients.
			if (input.workItemId && input.homeRunId)
				await new ComputerWorkflowContinuation(this.ctx.storage).recordFailure(
					input,
					failureReason,
				);
			throw new Error(failureReason);
		}
		// A cron turn with no prose commits a synthetic terminal note purely so
		// the named execution seals SUCCESS (ledger mirror + run lifecycle). That
		// placeholder is NOT genuine assistant cognition, so its commit must
		// suppress the memory/brain/daily-log/learning fan-out — otherwise
		// the identical string accumulates in the very stores these crons curate.
		const isSyntheticTerminalNote = !assistantText;
		const committedAssistantText =
			assistantText ||
			(pendingComputer
				? "Waiting for the existing native command."
				: "Cron maintenance cycle completed (tool work only, no assistant reply).");

		// A budget-gated turn settles NORMALLY (partial output + notice text)
		// under a distinct stopReason — a durable record that the loop was cut
		// by the mid-turn budget gate, not a model stop. Deliberately NOT a
		// throw: re-driving an over-budget turn would burn admission on every
		// Workflow retry while the budget stays exhausted.
		const settledStopReason = facetTurn.stopReason ?? "stop";
		const toolCalls = facetToolCallOutcomes(
			this.peekPendingToolSteps(input.runId),
		);

		return this.commitFacetWorkflowSegment(
			{ ...input, ...trustedTurnMemoryEffects(trust) },
			{
				text: committedAssistantText,
				stopReason: settledStopReason,
				toolCalls,
				suppressMemoryEffects: isSyntheticTerminalNote,
				...(input.workItemId &&
				input.homeRunId &&
				!isSyntheticTerminalNote &&
				facetTurn.modelIdentity
					? { modelIdentity: facetTurn.modelIdentity }
					: {}),
				...(facetTurn.usage ? { facetUsage: facetTurn.usage } : {}),
			},
		);
	},
};
