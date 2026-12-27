/**
 * Kernel — workstation adapter dispatch policy ("Home-initiated
 * workstation attachment security model").
 *
 * An explicit organization autonomy policy permits classified LOW/MEDIUM work
 * without another human decision, including kernel-selected and cold targets.
 * Critical actions, HIGH/unknown risk and unavailable authority remain gated.
 * Runtime availability is still enforced by the dispatch adapter.
 *
 * Without that opt-in, the legacy risk model remains:
 *  - LOW  → an authenticated human EXPLICITLY chose the target tedi, that
 *    workstation adapter is already provisioned AND currently running (no new
 *    spawn), and no high-risk signal is present. Auto-dispatch.
 *  - HIGH → anything else: kernel-initiated (LLM-suggested) dispatch, a cold/
 *    sleeping workstation adapter (a dispatch would trigger a spawn/wake), no
 *    authenticated human identity, or a high-risk route classification.
 *    Approval card before anything runs (pre-existing behavior).
 */

import {
	type DelegationAutonomyPolicy,
	decideAutonomousAction,
	delegationBriefStartsInAutoMode,
	humanReservedActionClasses,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { homeDelegationReservedHighRiskActions } from "./delegation-approval-routing";

export type WorkstationDispatchRisk = "low" | "high";

export interface WorkstationDispatchDecision {
	risk: WorkstationDispatchRisk;
	/** Policy permits dispatch without another human approval. */
	autoDispatch: boolean;
	/** Human-readable audit trail of WHY (persisted on run metadata). */
	reasons: string[];
}

export function classifyWorkstationDispatch(args: {
	autonomy?: DelegationAutonomyPolicy;
	content?: string;
	/** input.delegateToTediId was set by the caller (human picked the tedi). */
	explicitHumanDelegation: boolean;
	/** An authenticated user identity is on the request (speaker authority). */
	hasActingUser: boolean;
	/**
	 * The target workstation adapter is currently running (fresh heartbeat) — a
	 * dispatch will NOT trigger a new runtime spawn/wake. `null` = unknown.
	 */
	runtimeRunning: boolean | null;
	/**
	 * The target is an ISOLATE whose workstation is warm/available (a current
	 * `workstation_leases` seat). A dispatch attaches to an already-available
	 * workstation with no runtime spawn/wake. Optional + defaults `null`/absent.
	 */
	isolateWorkstationWarm?: boolean | null;
	/** Kernel route risk when the route planner ran (null for explicit delegation). */
	routeRisk?: "low" | "medium" | "high" | null;
	/** Organization-scoped Work risk, used only when no route risk was planned. */
	workItemRisk?: "low" | "medium" | "high" | "critical" | null;
}): WorkstationDispatchDecision {
	const reasons: string[] = [];
	if (
		args.content &&
		(delegationBriefStartsInAutoMode(args.autonomy, "delegation:embodied")
			? homeDelegationReservedHighRiskActions(args.content)
			: humanReservedActionClasses(args.content)
		).length
	)
		return {
			risk: "high",
			autoDispatch: false,
			reasons: ["human-reserved critical action"],
		};
	if (args.autonomy) {
		const decision = decideAutonomousAction({
			policy: args.autonomy,
			risk: args.content
				? (args.routeRisk ?? args.workItemRisk ?? "unknown")
				: "unknown",
			content: args.content ?? "",
			classId: "delegation:embodied",
		});
		const autoDispatch = args.hasActingUser && decision.autoApprove;
		return {
			risk: autoDispatch ? "low" : "high",
			autoDispatch,
			reasons: [
				args.hasActingUser ? decision.reason : "no authenticated operator",
			],
		};
	}

	if (!args.explicitHumanDelegation) {
		reasons.push("kernel-initiated dispatch (no explicit human target)");
	}
	if (!args.hasActingUser) {
		reasons.push("no authenticated human identity on the request");
	}
	// The "no spawn/wake" low-risk condition is satisfied by either a running
	// runtime surface or a warm/available workstation lease.
	const targetWarm =
		args.runtimeRunning === true || args.isolateWorkstationWarm === true;
	if (args.isolateWorkstationWarm === null) {
		reasons.push("target workstation lease read is unavailable");
	}
	if (!targetWarm) {
		if (
			args.runtimeRunning === false ||
			args.isolateWorkstationWarm === false
		) {
			reasons.push(
				"target workstation is not warm (dispatch would spawn/wake it)",
			);
		} else {
			reasons.push("target workstation warm-state unknown");
		}
	}
	if (args.routeRisk === "high") {
		reasons.push("route planner classified the work as high risk");
	}

	if (reasons.length > 0) {
		return { risk: "high", autoDispatch: false, reasons };
	}
	return {
		risk: "low",
		autoDispatch: true,
		reasons: [
			"explicit human delegation by an authenticated operator to an already-warm workstation adapter",
		],
	};
}
