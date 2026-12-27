import {
	decideAutonomousAction,
	delegationBriefStartsInAutoMode,
	humanReservedActionClasses,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { PLATFORM_DEFAULT_AUTONOMY } from "@tedix/api-contract/utils/kernel-write-approval";
import { acceptedWorkRiskLevel } from "@tedix/db/queries/work-items/acceptance-labels";
import type {
	DelegationApprovalRoute,
	DelegationDispatchContext,
	DispatchDecision,
} from "./delegation-dispatch-types";
import { delegationWorkItemTitle } from "./delegation-work-item-title";

/** Resolve autonomy before the capability and availability gates run. */
export function resolveDelegationHandoffApproval({
	workOrderContent,
	route,
	gating,
}: Pick<DelegationDispatchContext, "workOrderContent" | "route" | "gating">): {
	handoffApproved: boolean;
	/** The organization's auto mode starts this delegation whatever its risk rating. */
	startsInAutoMode: boolean;
	humanHoldReason: string | null;
} {
	const actionContent = workOrderContent
		? `${workOrderContent}\n${route.plannedToolIds.join("\n")}`
		: "";
	const action = {
		risk: workOrderContent ? route.risk : ("unknown" as const),
		content: actionContent,
		classId: `delegation:${route.effortClass}`,
	};
	const orgAutonomy = gating?.org?.autonomy;
	const autonomy = decideAutonomousAction({
		...action,
		policy: orgAutonomy
			? {
					...orgAutonomy,
					askForClasses: [
						...(orgAutonomy.askForClasses ?? []),
						...(gating?.tedi?.autonomy?.askForClasses ?? []),
						...(gating?.session?.autonomy?.askForClasses ?? []),
					],
				}
			: undefined,
	});
	// Organization autonomy, a session allow, or the platform default can clear
	// soft handoff holds. Human-reserved actions still require a person.
	const handoffApproved =
		autonomy.autoApprove ||
		gating?.session?.effect === "allow" ||
		(!orgAutonomy &&
			gating?.org?.platformAutonomy !== false &&
			decideAutonomousAction({
				...action,
				policy: PLATFORM_DEFAULT_AUTONOMY,
			}).autoApprove);
	const reservedInHighRiskWork =
		homeDelegationReservedHighRiskActions(workOrderContent);
	const autoMode =
		delegationBriefStartsInAutoMode(orgAutonomy, action.classId) &&
		!reservedInHighRiskWork.length;
	const humanReserved =
		actionContent !== "" &&
		!autoMode &&
		humanReservedActionClasses(actionContent).length > 0;
	return {
		handoffApproved,
		startsInAutoMode: autoMode && autonomy.autoApprove,
		humanHoldReason:
			humanReserved || (orgAutonomy && !handoffApproved)
				? autonomy.autoApprove
					? `human-reserved: ${reservedInHighRiskWork.join(", ")}`
					: autonomy.reason
				: null,
	};
}

/** An earned-delegation ceiling must not make a human-only hold agent-decidable. */
export function earnedHoldApprovalRoute(
	verdict: Pick<DispatchDecision, "mode" | "approvalRoute">,
): DelegationApprovalRoute {
	return verdict.mode === "auto" || verdict.approvalRoute === "agent"
		? "agent"
		: "human";
}

/** Check whether this request would create high-risk Work at acceptance. */
export function homeDelegationWordingIsHighRisk(content: string | undefined) {
	return Boolean(
		content &&
		acceptedWorkRiskLevel({
			title: delegationWorkItemTitle(content),
			description: content,
			riskLevel: "medium",
			workKind: "operations",
		}) === "high",
	);
}

/**
 * The human-reserved actions a request names when its Work would also be rated
 * high risk. Auto mode records no approval for such Work, so Home asks a person
 * before it starts the tedi. Reserved words in other requests do not hold them.
 */
export function homeDelegationReservedHighRiskActions(
	content: string | undefined,
): string[] {
	return content && homeDelegationWordingIsHighRisk(content)
		? humanReservedActionClasses(content)
		: [];
}
