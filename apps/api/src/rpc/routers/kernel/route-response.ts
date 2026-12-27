import type { DelegationWorkOrder } from "./delegation-work-order";
import type { DispatchDecision } from "./delegation-dispatch-types";
import {
	type HomeDelegationAgentReview,
	type ResolvedDelegationApprover,
	renderHeldDelegationLine,
} from "./delegation-approver";
import { CLOUD_PUSH_REFUSAL } from "@tedix/api-contract/utils/cloud-push";
import { guardKernelRouteDecision } from "./delegation-intent";
import type { KernelRouteDecision } from "./route-schema";
import type { KernelWriteProposalDeclined } from "./write-proposal";
import { renderWriteDeclined } from "./write-proposal-declines";

export interface HomeDelegationEvidence {
	workOrder: DelegationWorkOrder;
	decision: DispatchDecision;
	/**
	 * The org's validated agent approver for an agent-routable hold. Null when
	 * the hold is human-reserved or no valid approver resolved
	 * (`approverUnavailableReason` says why); the operator card then decides.
	 */
	approver?: ResolvedDelegationApprover | null;
	approverUnavailableReason?: string | null;
	/** Stamped by the turn body once the Work approval proposal exists. */
	agentReview?: HomeDelegationAgentReview | null;
}

export function constrainUnavailableDelegation<T extends KernelRouteDecision>(
	route: T,
	delegationAvailable: boolean | undefined,
): T {
	if (
		delegationAvailable !== false ||
		(route.routeKind !== "delegate_tedi" &&
			route.routeKind !== "suggest_handoff" &&
			route.routeKind !== "propose_tedi_plan")
	)
		return route;
	return {
		...route,
		routeKind: "answer_in_home",
		answer:
			"This local installation does not run tedis. I can draft in Home or use available local tools; use Tedix Cloud for delegated worker tasks.",
		rationale:
			"The installation has no tedi runtime, so approval cannot make this delegation executable.",
		plan: null,
		targetTediId: null,
		targetTediLabel: null,
		targetActivityId: null,
		plannedToolIds: [],
		toolIntent: null,
		workflowHint: null,
		clarifyingQuestion: null,
		evidenceExpectation: null,
	};
}

/** Last boundary before any executable recommendation is constructed. */
export function finalizeKernelRouteDecision<T extends KernelRouteDecision>(
	route: T,
	delegationAvailable?: boolean,
): T {
	return constrainUnavailableDelegation(
		guardKernelRouteDecision(route),
		delegationAvailable,
	);
}

export function renderDelegationResponse(
	route: KernelRouteDecision,
	delegation?: HomeDelegationEvidence | null,
): string {
	const owner = route.targetTediLabel?.trim() || "the selected tedi";
	if (!route.targetTediId) {
		return "I couldn't find a tedi for this request. Tell me who should handle it.";
	}
	if (!delegation) {
		return `This would suit ${owner}, but it hasn't started yet. Ask me to try another approach.`;
	}
	switch (delegation.decision.mode) {
		case "auto":
			return `On it — delegating to ${owner} now. I'll bring ${owner}'s result back here when it's done.`;
		case "needs_approval":
			return renderHeldDelegationLine(
				owner,
				delegation.approver?.label,
				delegation.workOrder.objective,
			);
		case "deferred":
			return `${owner} is busy with other delegated work right now. This is queued and starts automatically as soon as ${owner} has room; I'll bring the result back here.`;
		case "blocked":
		case "boot_unavailable":
			if (delegation.decision.reason === CLOUD_PUSH_REFUSAL)
				return CLOUD_PUSH_REFUSAL;
			return `I couldn't start ${owner} on this request. Ask me to try another approach.`;
		default:
			return `This needs approval before ${owner} can start.`;
	}
}

/**
 * Map a typed route decision to a concise, operator-grade assistant message.
 *
 * Never claims work was executed that v0 does not execute — delegate/read/write/
 * workflow routes describe the recommendation and the next step (which stays on
 * the existing approval path), they do not assert completion.
 *
 * @param writeDeclined - when a `propose_tool_write` route was internally
 *   declined by the write-proposal planner, pass the decline record here so the
 *   rendered message is honest about the outcome instead of over-promising
 *   "Confirm and I'll prepare it for approval" for a write that never formed.
 */
export function renderRouteResponse(
	route: KernelRouteDecision,
	writeDeclined?: KernelWriteProposalDeclined | null,
): string {
	switch (route.routeKind) {
		case "answer_in_home":
			return (
				route.answer?.trim() ||
				"I don't have enough to answer that from Home yet — could you add a bit more detail?"
			);

		case "ask_human":
			// Fallback when the planner routed ask_human without an actual question
			// (common for greetings/small talk): offer capabilities instead of a
			// dead-end "clarify" loop.
			return (
				route.clarifyingQuestion?.trim() ||
				"Tell me what you'd like done and I'll take it from there — I can answer questions about this org, read data from connected apps, or delegate work to your tedis."
			);

		case "propose_tool_write": {
			const appSlug = route.toolIntent?.appSlug?.trim();
			const appLabel = appSlug?.replaceAll("-", " ") || "the relevant app";
			// When the write-proposal planner already declined, render the honest
			// decline line instead of the optimistic "I'll prepare it for approval"
			// promise (which is false when nothing was formed). This covers render
			// paths where the decline outcome is already known at render time.
			// turn-work.ts independently overrides assistantContent from the outcome
			// too — this parameter avoids the optimistic text in any intermediate
			// render (logs, streaming previews, unit tests).
			if (writeDeclined) {
				return renderWriteDeclined(writeDeclined, route);
			}
			return `I'm checking how to make that change in ${appLabel}.`;
		}

		case "delegate_tedi": {
			return renderDelegationResponse(route);
		}

		case "run_workflow": {
			const workflow = route.workflowHint?.trim() || "a workflow";
			// evidenceExpectation is a full clause ("You should expect …"), not a
			// verb phrase, so the old `It will ${expectation}.` produced
			// "It will You should expect …." — emit it as its own sentence instead
			// (trailing period stripped, first letter capitalized → no double period).
			const raw = route.evidenceExpectation?.trim().replace(/[.\s]+$/, "");
			const expectation = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "";
			const base = `This fits the ${workflow} workflow.`;
			// Always leave an out: a wrong workflow match should cost the operator
			// one sentence, not a dead-end confirm loop.
			const out =
				"Press Start on this message to run it, or tell me what you're after and I'll route it differently.";
			return expectation ? `${base} ${expectation}. ${out}` : `${base} ${out}`;
		}

		default:
			return (
				route.answer?.trim() ||
				route.rationale?.trim() ||
				"I'm not sure how to route that yet — could you say a bit more?"
			);
	}
}
