import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import type {
	DelegationAuthorityEnvelope,
	DelegationCapabilityPlan,
} from "@tedix/api-contract/schemas/kernel-delegation";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

export type EarnedDelegationEnforcementMode = "shadow" | "enforce";

const ROUTE_RISK_RANK: Record<string, number> = {
	low: 0,
	medium: 1,
	high: 2,
	critical: 3,
};

function constraintStrings(
	constraints: Record<string, unknown>,
	key: string,
): string[] | null {
	const value = constraints[key];
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		return null;
	}
	return value as string[];
}

/**
 * Match concrete delegated work against one independently applied grant. Every
 * material dimension is fail-closed: action, environment, task family, route
 * risk, requested tool, spend posture, and recognized constraints.
 */
export function selectDelegationAuthorityEnvelope(input: {
	card: TediCapabilityCard;
	route: KernelRouteDecision;
	executionRequirement?: ExecutionRequirement;
	capabilityPlan?: DelegationCapabilityPlan;
	environment: string;
}): DelegationAuthorityEnvelope | null {
	const action = "kernel.receive_delegation";
	const plannedToolIds =
		input.capabilityPlan?.allowedToolIds ?? input.route.plannedToolIds;
	if (input.capabilityPlan?.missingCapabilities.length) return null;
	const surfaceToolIds =
		input.executionRequirement?.surface === "managed_job"
			? [
					"open_computer",
					"close_computer",
					"exec",
					"read_execution",
					"cancel_execution",
				]
			: input.executionRequirement?.surface === "workstation"
				? [
						"open_computer",
						"close_computer",
						"exec",
						"read_execution",
						"cancel_execution",
					]
				: [];
	const requestedTools = [...new Set([...plannedToolIds, ...surfaceToolIds])];
	if (!input.route.targetActivityId) return null;
	if (new Set(plannedToolIds).size !== plannedToolIds.length) return null;
	for (const grant of input.card.delegationEntrustments) {
		if (grant.activityId !== input.route.targetActivityId) continue;
		if (grant.expiresAt) {
			const expiry = Date.parse(grant.expiresAt);
			if (!Number.isFinite(expiry) || expiry <= Date.now()) continue;
		}
		if (!grant.actionPatterns.includes(action)) continue;
		if (!grant.scope.actions.includes(action)) continue;
		if (!grant.scope.environments.includes(input.environment)) continue;
		if (
			(ROUTE_RISK_RANK[input.route.risk] ?? Number.POSITIVE_INFINITY) >
			(ROUTE_RISK_RANK[grant.riskLevel] ?? -1)
		)
			continue;
		if (grant.scope.spendPermission !== "none") continue;
		if (
			requestedTools.some(
				(toolId) =>
					!grant.activityToolIds.includes(toolId) ||
					!grant.scope.toolIds.includes(toolId),
			)
		)
			continue;

		const knownConstraintKeys = new Set([
			"routeKinds",
			"effortClasses",
			"taskFamilies",
			"capabilities",
			"maximumRisk",
		]);
		if (
			Object.keys(grant.scope.constraints).some(
				(key) => !knownConstraintKeys.has(key),
			)
		)
			continue;
		const routeKinds = constraintStrings(grant.scope.constraints, "routeKinds");
		const effortClasses = constraintStrings(
			grant.scope.constraints,
			"effortClasses",
		);
		const constrainedFamilies = constraintStrings(
			grant.scope.constraints,
			"taskFamilies",
		);
		const capabilities = constraintStrings(
			grant.scope.constraints,
			"capabilities",
		);
		if (
			routeKinds === null ||
			effortClasses === null ||
			constrainedFamilies === null ||
			capabilities === null
		)
			continue;
		if (routeKinds.length > 0 && !routeKinds.includes(input.route.routeKind)) {
			continue;
		}
		if (
			effortClasses.length > 0 &&
			(!input.route.effortClass ||
				!effortClasses.includes(input.route.effortClass))
		)
			continue;
		if (
			constrainedFamilies.length > 0 &&
			!constrainedFamilies.includes(grant.taskFamily)
		)
			continue;
		if (
			capabilities.length > 0 &&
			(input.executionRequirement?.requiredCapabilities ?? []).some(
				(capability) => !capabilities.includes(capability),
			)
		)
			continue;
		const maximumRisk = grant.scope.constraints.maximumRisk;
		if (
			maximumRisk !== undefined &&
			(typeof maximumRisk !== "string" ||
				(ROUTE_RISK_RANK[input.route.risk] ?? Number.POSITIVE_INFINITY) >
					(ROUTE_RISK_RANK[maximumRisk] ?? -1))
		)
			continue;
		return {
			version: "earned-delegation.v1",
			grantId: grant.grantId,
			grantRevision: grant.grantRevision,
			decisionId: grant.decisionId,
			activityId: grant.activityId,
			activityVersion: grant.activityVersion,
			taskFamily: grant.taskFamily,
			riskLevel: input.route.risk,
			environment: input.environment,
			allowedToolIds: requestedTools,
			expiresAt: grant.expiresAt,
		};
	}
	return null;
}

export function hasMatchingDelegationEntrustment(input: {
	card: TediCapabilityCard;
	route: KernelRouteDecision;
	executionRequirement?: ExecutionRequirement;
	capabilityPlan?: DelegationCapabilityPlan;
	environment: string;
}): boolean {
	return selectDelegationAuthorityEnvelope(input) !== null;
}
