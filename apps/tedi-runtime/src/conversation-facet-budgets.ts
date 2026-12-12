import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { assertFacetToolRegistryAvailable } from "./facet-turn-guard";
import {
	resolveFacetStepCeiling,
	finalReportIsToolFree,
} from "./facet-turn-stop";
import {
	DelegationBudgetGate,
	isDelegatedToolCallBudgetStop,
} from "./delegation-budget";
import type { ConversationFacet } from "./conversation-facet";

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

	/** A spent tool-call budget still admits the tool-free closing answer. */
	toolBudgetFinalReport(this: ConversationFacet): boolean {
		return (
			finalReportIsToolFree(this.state.finalReportStop) &&
			this.state.budgetStop?.kind === "delegation_budget" &&
			isDelegatedToolCallBudgetStop(this.state.budgetStop.reason)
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
