import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { LaneDispatchPlanSchema } from "@tedix/api-contract/schemas/work-execution";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { agentTraits } from "./agent-traits";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { ServeOptions } from "./lane-serve-options";

export function dispatchPlan(item: DispatchItem) {
	const stored = (item.metadata?.laneDispatch as
		| { state?: WorkItem["dispatchState"]; reason?: unknown }
		| undefined) ?? { state: undefined };
	// Releasing a granted Check hold stored `reason: null` until 14 Dec 2026;
	// those Checks were skipped by every runner, so read null as no reason.
	const { reason, ...plan } = stored;
	return LaneDispatchPlanSchema.safeParse({
		...plan,
		...(reason === null ? {} : { reason }),
		state: item.dispatchState ?? stored.state,
	});
}

export function routingLabels(item: DispatchItem) {
	const risk = item.metadata?.routingRisk;
	return {
		risk:
			item.riskLevel === "critical" || item.riskLevel === "high"
				? item.riskLevel
				: risk === "low" || risk === "medium" || risk === "high"
					? risk
					: item.riskLevel,
		complexity:
			typeof item.metadata?.complexity === "string"
				? item.metadata.complexity
				: undefined,
		priority: item.priority,
	};
}

/**
 * The GitHub owner/name a runner needs as a source to claim this Work.
 * An explicit coordinator pin wins over the repository in Work provenance.
 */
export function requiredRepository(item: DispatchItem): string | undefined {
	const plan = item.metadata?.laneDispatch;
	if (isRecord(plan)) {
		const repository = plan.repository;
		if (typeof repository === "string" && repository.trim())
			return repository.trim();
	}
	const provenance = item.provenance;
	if (isRecord(provenance)) {
		const fullName = provenance.githubFullName;
		if (typeof fullName === "string" && /^[-\w.]+\/[-\w.]+$/.test(fullName))
			return fullName;
	}
}

export function assignedExecutor(item: {
	executorId?: string | null;
	executorType?: WorkItem["executorType"];
	metadata?: WorkItem["metadata"];
}) {
	return item.executorId ?? item.metadata?.executor;
}

export function isLocalAssignment(
	item: Parameters<typeof assignedExecutor>[0],
	executor: string,
) {
	return (
		assignedExecutor(item) === executor &&
		(item.executorType === undefined || item.executorType === "external_agent")
	);
}

export function matchesLaneAssignment(
	item: Parameters<typeof assignedExecutor>[0],
	executor: ServeOptions["executor"],
) {
	const assigned = String(assignedExecutor(item));
	if (
		agentTraits(assigned).requiresExternalAgentAssignment &&
		item.executorType !== "external_agent"
	)
		return false;
	return executor === "any-local"
		? (assigned === "any-local" ||
				LocalExecutorSchema.safeParse(assigned).success) &&
				(item.executorType == null || item.executorType === "external_agent")
		: isLocalAssignment(item, executor);
}

/** Work a person kept on its tool: only those fields count, never wording. */
export function keepsItsTool(
	item: Pick<DispatchItem, "metadata" | "executorId" | "executorType">,
): boolean {
	const metadata = item.metadata ?? {};
	const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
	const assigned = assignedExecutor(item);
	return (
		(item.executorType === "external_agent" &&
			typeof assigned === "string" &&
			agentTraits(assigned).keepsAssignment) ||
		metadata.onlyExecutor === true ||
		!!metadata.requiredExecutor ||
		!!metadata.executorRequirement ||
		tags.some((tag) => typeof tag === "string" && tag.startsWith("requires:"))
	);
}

/**
 * The done-when a dispatcher may accept a proposed item with: the item is
 * assigned to this executor and its description carries a `## Done when`
 * section. Anything else stays proposed for a human.
 */
export function proposedAcceptance(
	item: Pick<
		DispatchItem,
		"disposition" | "description" | "metadata" | "accountableOwnerId"
	> &
		Pick<DispatchItem, "executorId" | "executorType">,
	executor: ServeOptions["executor"],
): string | undefined {
	if (item.disposition !== "proposed") return;
	// Tedix refuses to accept work nobody answers for; leave it in triage.
	if (!item.accountableOwnerId) return;
	if (
		!matchesLaneAssignment(item, executor) ||
		assignedExecutor(item) === "any-local"
	)
		return;
	const match = /^## Done when\s*\n([\s\S]*?)(?=\n## |$)/m.exec(
		item.description ?? "",
	);
	const done = match?.[1]?.trim();
	return done && done.length <= 2000 ? done : undefined;
}
