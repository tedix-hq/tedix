import { earnedHoldApprovalRoute } from "./delegation-approval-routing";
import { hasMatchingDelegationEntrustment } from "./delegation-authority-envelope";
import { computeDispatchVerdict } from "./delegation-dispatch-decision";
import type {
	DelegationDispatchInput,
	DispatchDecision,
} from "./delegation-dispatch-types";
import { cloudPushRefusal } from "./delegation-request-classifiers";
import { classifyDelegationFailure } from "./delegation-failure";

/** Cross-agent error compounds past roughly 8–10 handoffs; widen the plan instead. */
export const MAX_DELEGATION_DEPTH = 10;

/**
 * Authorize supervised delegation. Capacity defers an otherwise automatic
 * dispatch; the run can start when a slot opens without an approval card.
 */
export function decideDelegationDispatch(
	input: DelegationDispatchInput,
): DispatchDecision {
	const decision = decideDelegationDispatchWithinCapacity(input);
	const capacity = input.targetCapacity;
	if (decision.mode !== "auto" || !capacity || capacity.active < capacity.limit)
		return decision;
	return {
		canAutoDispatch: false,
		mode: "deferred",
		reason: `capacity: target is already running ${capacity.active} of its ${capacity.limit} concurrent delegated runs; starts automatically when one finishes`,
		...(decision.earnedDelegationShadow
			? { earnedDelegationShadow: true as const }
			: {}),
	};
}

function decideDelegationDispatchWithinCapacity(
	input: DelegationDispatchInput,
): DispatchDecision {
	const { route, card } = input;
	const pushRefusal = cloudPushRefusal(
		input.workOrderContent,
		card?.repositoryUrl,
		input.executionRequirement,
	);
	if (pushRefusal) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: pushRefusal,
			failure: { category: "capability", retryable: false },
		};
	}
	if (input.capabilityPlan?.missingCapabilities.length) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: `capability gap: ${input.capabilityPlan.missingCapabilities.join(", ")}; Home must reroute to an executor with an exact catalog mapping`,
			failure: { category: "capability", retryable: false },
		};
	}

	const depth = input.delegationDepth ?? 0;
	if (depth >= MAX_DELEGATION_DEPTH) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: `delegation depth ${depth} reached the maximum chain depth of ${MAX_DELEGATION_DEPTH}; widen the plan instead of deepening the delegation chain`,
			failure: { category: "policy", retryable: false },
		};
	}

	const verdict = computeDispatchVerdict(input);
	if (verdict.mode === "blocked" || verdict.mode === "boot_unavailable") {
		return { ...verdict, failure: classifyDelegationFailure(verdict.reason) };
	}

	if (
		input.earnedDelegationEnforcement === "enforce" &&
		input.earnedDelegationActivityAllowed === false
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: earnedHoldApprovalRoute(verdict),
			reason:
				"target is enrolled in earned-delegation enforcement, but the route omitted or selected an activity outside the rollout allowlist",
		};
	}

	const matchingEntrustment =
		card !== null &&
		hasMatchingDelegationEntrustment({
			card,
			route,
			executionRequirement: input.executionRequirement,
			capabilityPlan: input.capabilityPlan,
			environment: input.executionEnvironment ?? "production",
		});
	// Enforce mode caps earned authority even in open testing. Outside enforce
	// mode, record the missing grant without changing the dispatch verdict.
	if (!matchingEntrustment && input.earnedDelegationEnforcement === "enforce") {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: earnedHoldApprovalRoute(verdict),
			reason: `target lacks a matching ${input.executionEnvironment ?? "production"} entrustment for this route risk, task family, tools, and constraints`,
		};
	}

	if (input.operatorHeldForApproval && verdict.mode === "auto") {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "operator explicitly held dispatch for approval",
		};
	}

	return matchingEntrustment
		? verdict
		: { ...verdict, earnedDelegationShadow: true };
}
