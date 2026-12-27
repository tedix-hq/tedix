import type { BaseContext } from "../../orpc";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	decideAutonomousAction,
	delegationBriefStartsInAutoMode,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { KernelRouteDecisionSchema } from "../kernel/route-schema";
import { buildDelegationWorkOrder } from "../kernel/delegation-work-order";
import { homeDelegationWordingIsHighRisk } from "../kernel/delegation-approval-routing";
import { decideDelegationDispatch } from "../kernel/delegation-dispatch";
import { resolveEarnedDelegationEnforcement } from "../kernel/dispatch-policy";
import { getTediCapabilityCards } from "../kernel/tedi-capabilities";
import { readOrgDispatchPolicyLayer } from "../kernel/tedi-delegation-policy";
import { nonNullRecord } from "../kernel/runtime-shared";
import { countActiveDelegatedRunsByTedi } from "@tedix/db/queries/kernel-run-reads";
import {
	DELEGATION_LOAD_WINDOW_MS,
	delegationCapacity,
} from "../kernel/delegation-load";
import { reviewWorkstationDelegationAutonomy } from "./delegation-autonomy-workstation-policy";
import {
	approvalHeldDelegation,
	kernelDelegationRecommendationFromRun,
} from "./delegation-work-order";

export async function reviewDelegationAutonomy(
	context: BaseContext,
	run: KernelRuntimeRun,
): Promise<{
	allowed: boolean;
	reason: string;
	workstation?: boolean;
	executionBlocked?: boolean;
	policyPack?: { id: string; version: number };
}> {
	const direct = await reviewWorkstationDelegationAutonomy(context, run);
	if (direct) return direct;
	const pending = kernelDelegationRecommendationFromRun(run);
	if (
		!pending ||
		pending.delegation.resolutionStatus ||
		approvalHeldDelegation(pending.delegation)
	)
		return {
			allowed: false,
			reason: "not an unresolved policy-eligible delegation",
		};
	const route = KernelRouteDecisionSchema.safeParse(
		pending.metadata.kernelRoute,
	);
	const source = pending.workOrder.sourceContent;
	if (!route.success || typeof source !== "string" || !source.trim())
		return {
			allowed: false,
			reason: "stored route or source request is unavailable",
		};
	const [policy, cards, load] = await Promise.all([
		readOrgDispatchPolicyLayer(context.db, run.organizationId),
		getTediCapabilityCards(context.db, run.organizationId),
		countActiveDelegatedRunsByTedi(context.db, {
			organizationId: run.organizationId,
			updatedSince: new Date(
				Date.now() - DELEGATION_LOAD_WINDOW_MS,
			).toISOString(),
		}),
	]);
	if (!policy?.autonomy)
		return { allowed: false, reason: "no active autonomy policy" };
	const card =
		cards.find((candidate) => candidate.tediId === pending.targetTediId) ??
		null;
	const environment = context.env.ENVIRONMENT ?? "development";
	const earnedDelegationEnforcement = resolveEarnedDelegationEnforcement({
		policy: policy.earnedDelegation,
		activityId: route.data.targetActivityId,
		tediId: pending.targetTediId,
		environment,
	});
	const workOrder = buildDelegationWorkOrder({
		route: route.data,
		card,
		userContent: source,
		executionEnvironment: environment,
		authorityMode: earnedDelegationEnforcement,
	});
	const decision = decideDelegationDispatch({
		route: route.data,
		card,
		speaker: { approvalAuthority: true },
		workOrderContent: source,
		executionRequirement: workOrder.executionRequirement,
		capabilityPlan: workOrder.capabilityPlan,
		executionEnvironment: environment,
		earnedDelegationEnforcement,
		earnedDelegationActivityAllowed: Boolean(
			route.data.targetActivityId &&
			policy.earnedDelegation?.activityIds.includes(
				route.data.targetActivityId,
			),
		),
		gating: { org: policy, tedi: card?.dispatchPolicy },
		delegationDepth: Number(nonNullRecord(run.metadata)?.delegationDepth ?? 0),
		// A policy release must not push a held run into a tedi already at its
		// delegated-run limit; the next sweep releases it once one finishes.
		targetCapacity: card ? delegationCapacity(card, load) : undefined,
	});
	const classId = `delegation:${route.data.effortClass ?? "unknown"}`;
	// Outside auto mode a policy release approves no high-risk Work, and Work
	// rated high risk by its wording cannot start without an approval; the
	// operator card or approval tedi decides.
	const releasable = decision.canAutoDispatch && decision.mode === "auto";
	const needsApprover =
		releasable &&
		!delegationBriefStartsInAutoMode(policy.autonomy, classId) &&
		homeDelegationWordingIsHighRisk(source);
	return {
		allowed: releasable && !needsApprover,
		policyPack: policy.autonomy.policyPack,
		reason: needsApprover
			? "the request's wording makes its Work high risk, which a policy release cannot approve"
			: decision.reason,
		executionBlocked:
			decision.mode === "blocked" &&
			decideAutonomousAction({
				policy: policy.autonomy,
				risk: route.data.risk,
				content: source,
				classId,
			}).autoApprove,
	};
}
