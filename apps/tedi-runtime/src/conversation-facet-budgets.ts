import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { assertFacetToolRegistryAvailable } from "./facet-turn-guard";
import {
	resolveFacetStepCeiling,
	finalReportIsToolFree,
} from "./facet-turn-stop";
import {
	DelegationBudgetGate,
	budgetStopAllowsClosingAnswer,
} from "./delegation-budget";
import type {
	ConversationFacet,
	ConversationParentPort,
} from "./conversation-facet";
import { PiTurnAccounting } from "./pi-turn-accounting";

export function createConversationTurnAccounting(
	storage: DurableObjectStorage,
	parent: () => Promise<ConversationParentPort>,
): PiTurnAccounting {
	return new PiTurnAccounting(storage, {
		reconcileEffect: async (runId, toolCallId) =>
			(await parent()).reconcileFacetToolEffect(runId, toolCallId),
		assertActive: async (runId) => (await parent()).assertChatTurnActive(runId),
		reserveStep: async (input) => {
			await new DelegationBudgetGate(storage).reserveInference(
				input.runId,
				input.stepId,
				input.estimatedTokens,
			);
			return (await parent()).reservePiStep(input);
		},
		recordStep: async (input) => {
			await new DelegationBudgetGate(storage).recordInferenceUsage(
				input.runId,
				input.stepId,
				input.actualTokens,
			);
			return (await parent()).recordPiStep(input);
		},
	});
}

export const conversationBudgets = {
	/** Per-turn provider-call and delegation ceilings; spend is admitted per call
	 * against the organization's monthly credit pool. */
	async checkNativeToolBudget(this: ConversationFacet): Promise<boolean> {
		if (this.state.budgetStop) return true;
		if (await this["checkDelegationBudget"]()) return true;
		try {
			const runId = this["requireRunId"]();
			const checkpoint = await this["accounting"].inspect(runId);
			const stepCount = checkpoint.attempts.filter(
				(attempt) => attempt.phase !== "prepared",
			).length;
			const ceiling = resolveFacetStepCeiling(this.state.maxSteps);
			if (ceiling !== null && stepCount >= ceiling) {
				this["setState"]({
					...this.state,
					budgetStop: {
						kind: "step_ceiling",
						reason: `per-turn provider-call ceiling reached (${stepCount}/${ceiling} steps)`,
					},
					recoveryBlockedRunId: runId,
				});
				return true;
			}
			return false;
		} catch (error) {
			console.error("[tedi.pi.budget] native tool budget check failed", {
				exception: exceptionTopology(error),
			});
			return this["accounting"].block(error);
		}
	},

	stopDelegationBudget(this: ConversationFacet, reason: string): void {
		this["setState"]({
			...this.state,
			budgetStop: { kind: "delegation_budget", reason },
			recoveryBlockedRunId: this.state.runId,
		});
	},

	/** A spent tool-call or time budget still admits the tool-free closing answer. */
	toolBudgetFinalReport(this: ConversationFacet): boolean {
		return (
			finalReportIsToolFree(this.state.finalReportStop) &&
			this.state.budgetStop?.kind === "delegation_budget" &&
			budgetStopAllowsClosingAnswer(this.state.budgetStop.reason)
		);
	},

	async checkDelegationBudget(this: ConversationFacet): Promise<boolean> {
		if (!this.state.delegationBudget) return false;
		const reason = await new DelegationBudgetGate(
			this["ctx"].storage,
		).stopReason(this["requireRunId"]());
		if (reason) this["stopDelegationBudget"](reason);
		return Boolean(reason);
	},

	assertToolRegistryAvailable(this: ConversationFacet): void {
		if (
			this.state.toolRegistryUnavailableRunId === this.state.runId &&
			this.state.runId
		)
			assertFacetToolRegistryAvailable({ code: "facet_tool_unavailable" });
	},
};
