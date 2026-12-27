import {
	homeDelegationWordingIsHighRisk,
	resolveDelegationHandoffApproval,
} from "./delegation-approval-routing";
import type {
	DelegationDispatchContext,
	DispatchDecision,
} from "./delegation-dispatch-types";
import { requiresWorkstationLease } from "./delegation-execution-requirement";
import { resolveLayeredDispatchPolicy } from "./dispatch-policy";

const AVAILABLE_STATES = new Set(["running", "active"]);

/** Evaluate the first applicable gate before earned authority and capacity. */
export function computeDispatchVerdict(
	input: DelegationDispatchContext,
): DispatchDecision {
	const { route, card, speaker } = input;
	const { handoffApproved, startsInAutoMode, humanHoldReason } =
		resolveDelegationHandoffApproval(input);
	if (humanHoldReason !== null) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: humanHoldReason,
		};
	}

	const needsWorkstation = input.executionRequirement
		? requiresWorkstationLease(input.executionRequirement)
		: route.effortClass === "embodied";
	if (input.executionRequirement?.satisfiable === false) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: input.executionRequirement.reason,
		};
	}
	if (!card) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: "no capability data for target",
		};
	}

	// An allow never weakens the remaining checks.
	if (input.gating) {
		const layered = resolveLayeredDispatchPolicy(input.gating);
		if (layered.effect === "deny") {
			return {
				canAutoDispatch: false,
				mode: "needs_approval",
				approvalRoute: "human",
				reason: `dispatch denied by ${layered.layer} policy: ${layered.reason}`,
			};
		}
	}

	// A configured repository can mark a target embodied without giving it a
	// warm lease. Running and standby isolates can warm their own workstations;
	// a cold body cannot start the first turn.
	if (
		card.embodied === true &&
		needsWorkstation &&
		card.hasWarmWorkstationLease !== true
	) {
		if (
			!AVAILABLE_STATES.has(card.availability) &&
			card.availability !== "standby"
		) {
			return {
				canAutoDispatch: false,
				mode: "boot_unavailable",
				reason:
					"target body is cold; isolate is not running and no warm workstation lease exists; refusing dispatch instead of enqueuing a child that fails its first turn",
			};
		}
		if (!handoffApproved)
			return {
				canAutoDispatch: false,
				mode: "needs_approval",
				approvalRoute: "human",
				reason:
					"embodied work for an isolate with a cold workstation lease; approve to dispatch, then the tedi warms its own workstation on the first turn",
			};
	}

	// A warm repository workstation may still be installing dependencies.
	if (
		!handoffApproved &&
		card.embodied === true &&
		needsWorkstation &&
		card.hasRepository === true &&
		card.hasWarmWorkstationLease === true &&
		card.environmentReady === false
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason:
				"workstation warming: the workstation is up but not yet environment-ready (deps installing); holding until depsReady, then retry",
		};
	}

	// An autonomous target can wake for a cognitive turn, subject to the
	// remaining scope, speaker, and risk checks.
	if (
		!handoffApproved &&
		!AVAILABLE_STATES.has(card.availability) &&
		card.requiresApproval
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "target not active",
		};
	}
	if (needsWorkstation && card.embodied === false) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason:
				"capability gap: embodied work targeted at a tedi without body/workstation capability",
		};
	}
	if (card.requiresApproval === true && !handoffApproved) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "agent",
			reason: "target requires approval for its actions",
		};
	}
	if (card.scopeGroups.length === 0) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "target has no authorized scope groups",
		};
	}

	// An admitted external agent can rely on a standing policy allow but cannot
	// create that allow itself.
	if (
		!speaker?.approvalAuthority &&
		!(speaker?.policyDelegationAuthority && handoffApproved)
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "speaker lacks approval authority",
		};
	}
	if (route.risk === "high" && !startsInAutoMode) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "agent",
			reason: "route classified as high risk",
		};
	}

	// An authorized person approves high-risk Work by asking. An agent relying
	// on standing policy still needs someone to approve the Work, unless the
	// organization's auto mode already lets high-risk Work start.
	if (
		!startsInAutoMode &&
		!speaker?.approvalAuthority &&
		homeDelegationWordingIsHighRisk(input.workOrderContent)
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "agent",
			reason:
				"the request mentions billing, payments, sign-in, permissions, outbound messages or similar, so its Work is high risk and needs approval before the tedi starts",
		};
	}
	return {
		canAutoDispatch: true,
		mode: "auto",
		reason: startsInAutoMode
			? "authorized delegation to an active in-scope target; the organization's auto mode starts it whatever its risk rating"
			: "authorized operator delegating to an active in-scope target with no high-risk signal",
	};
}
