import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import type { KernelContext } from "./context-assembly";
import type { KernelRouteDecision } from "./route-schema";

const MAX_PLAN_OWNERS_DEFAULT = 16;
type PlanDependencyEdge = NonNullable<
	KernelRouteDecision["plan"]
>["dependencies"][number];

/** Drop only DFS back edges, preserving proposal order for the remaining blockers. */
function pruneDependencyCycles(
	edges: PlanDependencyEdge[],
): PlanDependencyEdge[] {
	const outgoing = new Map<string, PlanDependencyEdge[]>();
	const owners = new Set<string>();
	for (const edge of edges) {
		owners.add(edge.fromOwner);
		owners.add(edge.toOwner);
		const list = outgoing.get(edge.fromOwner);
		if (list) list.push(edge);
		else outgoing.set(edge.fromOwner, [edge]);
	}
	const active = new Set<string>();
	const visited = new Set<string>();
	const dropped = new Set<PlanDependencyEdge>();
	function visit(owner: string) {
		if (visited.has(owner)) return;
		visited.add(owner);
		active.add(owner);
		for (const edge of outgoing.get(owner) ?? []) {
			if (active.has(edge.toOwner)) dropped.add(edge);
			else visit(edge.toOwner);
		}
		active.delete(owner);
	}
	for (const owner of owners) visit(owner);
	return edges.filter((edge) => !dropped.has(edge));
}

export function buildModelHomePlan(input: {
	route: KernelRouteDecision;
	roster: KernelContext["tedis"];
	runId: string;
	createdAt: string;
	objectiveId?: string;
	maxOwners?: string;
}): HomePlan | null {
	const { route, runId } = input;
	const proposal = route.plan;
	if (!proposal) return null;
	const configuredMax = Number(input.maxOwners);
	const limit =
		Number.isSafeInteger(configuredMax) && configuredMax > 0
			? Math.min(configuredMax, input.roster.length)
			: MAX_PLAN_OWNERS_DEFAULT;
	if (proposal.assignments.length < 2 || proposal.assignments.length > limit)
		return null;

	const roster = new Map(input.roster.map((tedi) => [tedi.id, tedi]));
	const assigned = new Set<string>();
	const assignments: HomePlan["assignments"] = [];
	for (const { ownerTediId, objective: rawObjective } of proposal.assignments) {
		const owner = roster.get(ownerTediId);
		const objective = rawObjective.trim();
		if (!owner || assigned.has(ownerTediId) || !objective) return null;
		assigned.add(ownerTediId);
		assignments.push({
			id: `${runId}:assignment:${assignments.length + 1}:${owner.id}`,
			ownerTediId: owner.id,
			ownerSlug: owner.slug,
			ownerLabel: owner.name,
			routeKind: "agent",
			objective:
				objective.length > 600
					? `${objective.slice(0, 599).trimEnd()}…`
					: objective,
			expectedEvidence: [
				"Report the result and supporting evidence or explain what blocked the assignment.",
			],
			risk: route.risk,
			confidence: Math.max(0, Math.min(1, route.confidence)),
			requiresApproval: true,
			required: true,
			status: "proposed",
		});
	}

	const edges = new Map<string, PlanDependencyEdge>();
	for (const edge of proposal.dependencies) {
		if (
			edge.fromOwner !== edge.toOwner &&
			assigned.has(edge.fromOwner) &&
			assigned.has(edge.toOwner)
		)
			edges.set(JSON.stringify([edge.fromOwner, edge.toOwner]), edge);
	}

	return {
		id: `${runId}:plan`,
		status: "proposed",
		summary: `Proposed ${assignments.length} tedi assignments for approval.`,
		source: "kernelRuntime.routePlanner",
		createdAt: input.createdAt,
		objectiveId: input.objectiveId ?? null,
		assignments,
		attentionRoutes: [],
		dependencies: pruneDependencyCycles([...edges.values()]).map((edge) => ({
			fromOwnerTediId: edge.fromOwner,
			toOwnerTediId: edge.toOwner,
			reason: edge.reason.trim().slice(0, 300),
		})),
	};
}

export function kernelPlanAssistantContent(plan: HomePlan): string {
	const rows = plan.assignments
		.map(
			(assignment, index) =>
				`${index + 1}. ${assignment.ownerLabel}: ${assignment.objective}`,
		)
		.join("\n");
	const homeRunId = plan.id.endsWith(":plan")
		? plan.id.slice(0, -":plan".length)
		: plan.id;
	return `I drafted a Home plan with ${plan.assignments.length} proposed assignments. Review them before dispatch:\n${rows}\n\nApprove all: tedix approve ${homeRunId} (interactive: /approve ${homeRunId})\nReject all: tedix reject ${homeRunId} (interactive: /reject ${homeRunId})`;
}

export function previewPlanContent(content: string): string {
	const trimmed = content.trim().replace(/\s+/g, " ");
	return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
}

export const HOME_PLAN_ASSIGNMENT_SCOPE_INSTRUCTIONS = [
	"Assignment scope is authoritative: execute and report only the objective above.",
	"The original Home request is supporting context for facts, identifiers, and constraints, but sibling assignments remain out of scope.",
	"Do not perform, summarize, or claim completion of another owner's objective; Home will synthesize the branches.",
].join(" ");

export function homePlanAssignmentDispatchContent(input: {
	assignment: HomePlan["assignments"][number];
	homeRunId: string;
	plan: HomePlan;
	sourceRequest?: string | null;
	workItemId: string;
}): string {
	const evidence = input.assignment.expectedEvidence
		.map((item) => `- ${item}`)
		.join("\n");
	const sourceRequest = input.sourceRequest ?? "";
	return [
		`Home approved this assignment for ${input.assignment.ownerLabel}.`,
		"",
		`Objective: ${input.assignment.objective}`,
		"",
		HOME_PLAN_ASSIGNMENT_SCOPE_INSTRUCTIONS,
		...(sourceRequest
			? ["", "Original Home request (supporting context only):", sourceRequest]
			: []),
		`Work Item: ${input.workItemId}`,
		`Home plan: ${input.plan.id}`,
		`Home run: ${input.homeRunId}`,
		"",
		"Return concise evidence to Home when complete:",
		evidence || "- Result summary tied back to the Home request.",
	].join("\n");
}
