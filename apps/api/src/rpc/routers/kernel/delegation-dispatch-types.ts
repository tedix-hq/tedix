import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import type { DelegationCapabilityPlan } from "@tedix/api-contract/schemas/kernel-delegation";
import type { EarnedDelegationEnforcementMode } from "./delegation-authority-envelope";
import type { DelegationFailureClassification } from "./delegation-failure";
import type { DispatchPolicyLayer } from "./dispatch-policy";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

export type DelegationApprovalRoute = "agent" | "human";

export interface DelegationGating {
	session?: DispatchPolicyLayer | null;
	tedi?: DispatchPolicyLayer | null;
	org?: DispatchPolicyLayer | null;
}

export interface DispatchDecision {
	canAutoDispatch: boolean;
	reason: string;
	mode: "auto" | "needs_approval" | "blocked" | "boot_unavailable" | "deferred";
	/** Who may decide a hold. Present only for `needs_approval`. */
	approvalRoute?: DelegationApprovalRoute;
	/** Present only for hard failures (`blocked`, `boot_unavailable`). */
	failure?: DelegationFailureClassification;
	/** The target lacked a matching task-scoped grant and was not in enforce mode. */
	earnedDelegationShadow?: true;
}

export interface DelegationDispatchContext {
	workOrderContent?: string;
	route: KernelRouteDecision;
	card: TediCapabilityCard | null;
	speaker: {
		approvalAuthority?: boolean;
		policyDelegationAuthority?: boolean;
	} | null;
	executionRequirement?: ExecutionRequirement;
	/** Optional session → tedi → organization policy layers; a deny short-circuits. */
	gating?: DelegationGating | null;
}

export interface DelegationDispatchInput extends DelegationDispatchContext {
	capabilityPlan?: DelegationCapabilityPlan;
	operatorHeldForApproval?: boolean;
	/** Shadow records misses without changing dispatch; enforce gates them. */
	earnedDelegationEnforcement?: EarnedDelegationEnforcementMode;
	/** False in enforce mode holds dispatch even if the planner omitted the activity. */
	earnedDelegationActivityAllowed?: boolean;
	executionEnvironment?: string;
	/** A top-level Home turn is depth 0; each subsequent delegation adds one. */
	delegationDepth?: number;
	/** A target at its limit defers an otherwise automatic dispatch. */
	targetCapacity?: { active: number; limit: number };
}
