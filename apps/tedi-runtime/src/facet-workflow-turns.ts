import {
	isBlindVerificationSession,
	isWorkflowSynthesisSession,
} from "@tedix/api-contract/utils/runtime-identity";
import { OWN_MODEL_ONLY_STOP_REASON } from "@tedix/api-contract/schemas/runtime-entitlements";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { type TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import {
	isStallRecoverySession,
	isStateChangeSession,
} from "./cognitive-addenda";
import { ComputerWorkflowContinuation } from "./computer-workflow-continuation";
import { canWaitWithoutAssistant } from "./computer-workflow-segment";
import { cronFacetToolSurface } from "./cron-tool-surface";
import { cronTurnMaxSteps, facetTurnFailureReason } from "./cron-turn-outcome";
import { isDurableObjectTurnResetError } from "./durable-object-recovery";
import type {
	FacetWorkflowTurnInput,
	FacetWorkflowTurnResult,
} from "./chat-turn-input";
import type { FacetBudgetStopReason } from "./facet-turn-stop";
import {
	commitmentWakeMaxSteps,
	facetTurnBudgetClass,
} from "./inference-guardrails";
import { mcpTurnSurfaceTrust } from "./mcp-caller-trust";
import { facetToolCallOutcomes, type FacetTurnUsage } from "./step-telemetry";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import {
	trustedTurnMemoryEffects,
	untrustedTurnSystemAddendum,
} from "./turn-trust";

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

/**
 * A recovery wake starts without the transcript of earlier wakes, which grew by
 * thousands of tokens a day. The last answer stays: it names the requests and
 * records already in use, so the tedi does not ask a person the same thing twice.
 */
function withPreviousRecovery(
	host: Pick<RuntimeFacetTurnsHost, "sessionRepo">,
	input: Pick<FacetWorkflowTurnInput, "sessionKey" | "userTs">,
	text: string,
): string {
	const previous = host.sessionRepo
		.getBranch(input.sessionKey)
		.findLast(
			(entry) =>
				entry.type === "message" &&
				entry.role === "assistant" &&
				entry.ts < input.userTs,
		);
	return previous
		? `${text}\n\nYour answer from the previous recovery of this scope. It may be out of date: read each item again before you rely on it, and reuse the requests it names.\n${previous.content}`
		: text;
}

// Leave time for admission and settlement within the 10-minute Workflow step.
const WORKFLOW_FACET_TIMEOUT_MS = 9 * 60_000;

const OWN_MODEL_ONLY_NOTICE =
	"Tedix credits are unavailable for this turn, so I skipped skill ranking, tools, and code execution.";

export const facetWorkflowTurns = {
	async runFacetWorkflowTurnImpl(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput,
		completionText?: string,
		ownModelRef?: string,
	): Promise<FacetWorkflowTurnResult> {
		// A turn with its own time limit is stopped by that limit alone.
		const workflowDeadlineAt = input.delegationBudget?.closing
			? Infinity
			: Date.now() + WORKFLOW_FACET_TIMEOUT_MS;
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

		const trust = mcpTurnSurfaceTrust(input);
		const isCronTurn = input.trustedInstructionOrigin === "cron";
		// Notifications rebuild from canonical state. A command continuation
		// still needs the transcript of its current run.
		const freshHistory =
			Boolean(ownModelRef) ||
			isCronTurn ||
			(isStateChangeSession(input.sessionKey) && !input.computerContinuation);
		const userText = completionText
			? `${input.userText}\n\n${completionText}`
			: input.userText;
		const modelUserText =
			!ownModelRef && freshHistory && isStallRecoverySession(input.sessionKey)
				? withPreviousRecovery(this, input, userText)
				: userText;
		// The credit-limited reply uses only the supplied message. Even turn
		// preparation can run metered work (for example skill ranking).
		const setup = ownModelRef
			? {
					tools: {},
					turnBinding: null,
					stableSystemPrefix: undefined,
					system: [
						this.state.systemPrompt,
						"Tedix credits are unavailable. Answer in plain text using the supplied message. Tools and additional context are unavailable; do not claim to have read records or taken actions. For a mention in a Work comment, write the answer here; Tedix will post it back to the task.",
						trust === "untrusted" ? untrustedTurnSystemAddendum("mcp") : "",
					]
						.filter(Boolean)
						.join("\n\n"),
				}
			: await this.prepareMcpFacetTurn({
					freshHistory,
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
					scheduledBy: input.scheduledBy,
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
				freshHistory,
				// Wakes and other workflow turns can use the chat model while still
				// needing the workflow's time budget for multiple model/tool rounds.
				workflowDeadlineAt,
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
				ownModelRef,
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
			isCronTurn: isMaintenanceCycle && !ownModelRef,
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
		const committedAssistantText = ownModelRef
			? `${assistantText}\n\n${OWN_MODEL_ONLY_NOTICE}`
			: assistantText ||
				(pendingComputer
					? "Waiting for the existing native command."
					: "Cron maintenance cycle completed (tool work only, no assistant reply).");

		// A budget-gated turn settles NORMALLY (partial output + notice text)
		// under a distinct stopReason — a durable record that the loop was cut
		// by the mid-turn budget gate, not a model stop. Deliberately NOT a
		// throw: re-driving an over-budget turn would burn admission on every
		// Workflow retry while the budget stays exhausted.
		const settledStopReason = ownModelRef
			? OWN_MODEL_ONLY_STOP_REASON
			: (facetTurn.stopReason ?? "stop");
		const toolCalls = facetToolCallOutcomes(
			this.peekPendingToolSteps(input.runId),
		);

		return this.commitFacetWorkflowSegment(
			{ ...input, ...trustedTurnMemoryEffects(trust) },
			{
				text: committedAssistantText,
				stopReason: settledStopReason,
				toolCalls,
				suppressMemoryEffects: isSyntheticTerminalNote || Boolean(ownModelRef),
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
