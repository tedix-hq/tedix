import type { DbQueryClient } from "../../query-client";
import {
	readFleetAggregates,
	summarizeFleetCapacity,
} from "./fleet-aggregates";

type CountRow = { key: string; count: number };
const countMap = (rows: CountRow[]) =>
	Object.fromEntries(rows.map((row) => [row.key, row.count]));
const sum = (rows: Array<{ count: number }>) =>
	rows.reduce((total, row) => total + row.count, 0);

export async function getWorkFleetProjection(
	db: DbQueryClient,
	p: { orgId: string; now: string },
) {
	const aggregates = await readFleetAggregates(db, p);
	const {
		workItemRows,
		attemptRows,
		admissionRows,
		latestRejectedRows,
		approvalRows,
		interactionRows,
	} = aggregates;
	const { resources, budgets, exhaustedBudgets } =
		summarizeFleetCapacity(aggregates);
	const staleLeases = attemptRows.reduce((n, row) => n + row.stale, 0);
	const actionableStaleLeases = attemptRows.reduce(
		(n, row) => n + row.staleActionable,
		0,
	);
	const latestRejected = latestRejectedRows[0]?.count ?? 0;
	const approvalBy = countMap(approvalRows);
	const awaitingDecision = approvalBy.pending ?? 0;
	const awaitingResponse = interactionRows.reduce(
		(n, row) => n + row.awaiting,
		0,
	);
	const overdue = interactionRows.reduce((n, row) => n + row.overdue, 0);
	const attentionActions = [
		{
			key: "exhausted_budgets" as const,
			severity: "critical" as const,
			count: exhaustedBudgets,
			label: "Restore budget capacity",
			rationale:
				"Exhausted envelopes prevent otherwise eligible work from being admitted.",
			href: "/usage" as const,
		},
		{
			key: "stale_attempt_leases" as const,
			severity: "critical" as const,
			count: actionableStaleLeases,
			label: "Recover stale Attempts",
			rationale:
				"Elapsed execution leases need recovery before their work can be admitted again.",
			href: "/work?tab=in-progress" as const,
		},
		{
			key: "rejected_admissions" as const,
			severity: "high" as const,
			count: latestRejected,
			label: "Resolve admission blockers",
			rationale:
				"Current admission rejections identify work that cannot start under canonical policy.",
			href: "/work?tab=in-progress" as const,
		},
		{
			key: "saturated_resources" as const,
			severity: "high" as const,
			count: resources.saturatedPoolCount,
			label: "Relieve resource saturation",
			rationale:
				"Saturated pools serialize or block new Attempts that require their capacity.",
			href: "/computers/limits" as const,
		},
		{
			key: "overdue_interactions" as const,
			severity: "high" as const,
			count: overdue,
			label: "Answer overdue interactions",
			rationale:
				"Overdue targeted responses can hold admitted work in a durable waiting state.",
			href: "/work?tab=needs-you&type=questions" as const,
		},
		{
			key: "approval_backlog" as const,
			severity: "medium" as const,
			count: awaitingDecision,
			label: "Decide pending approvals",
			rationale:
				"Pending authority decisions keep accepted work outside admission.",
			href: "/work?tab=needs-you&type=approvals" as const,
		},
		{
			key: "interaction_backlog" as const,
			severity: "medium" as const,
			count: Math.max(0, awaitingResponse - overdue),
			label: "Respond to open interactions",
			rationale:
				"Open questions, inputs, and handoffs may be the next dependency for waiting work.",
			href: "/work?tab=needs-you&type=questions" as const,
		},
	].filter((action) => action.count > 0);
	return {
		observedAt: p.now,
		workItems: {
			total: sum(workItemRows),
			byDisposition: countMap(workItemRows),
		},
		attempts: {
			total: sum(attemptRows),
			byRuntimeState: countMap(attemptRows),
			active: attemptRows.reduce((n, row) => n + row.active, 0),
			staleLeases,
			withoutAdmission: attemptRows.reduce(
				(n, row) => n + row.withoutAdmission,
				0,
			),
		},
		admissions: {
			total: sum(admissionRows),
			byEffectiveState: countMap(admissionRows),
			latestRejected,
		},
		approvals: {
			total: sum(approvalRows),
			byEffectiveStatus: approvalBy,
			awaitingDecision,
		},
		interactions: {
			total: sum(interactionRows),
			byEffectiveState: countMap(interactionRows),
			awaitingResponse,
			overdue,
		},
		resources,
		budgets,
		attention: {
			staleAttemptLeases: actionableStaleLeases,
			rejectedAdmissions: latestRejected,
			approvalBacklog: awaitingDecision,
			interactionBacklog: awaitingResponse,
			saturatedResources: resources.saturatedPoolCount,
			exhaustedBudgets,
			actions: attentionActions,
		},
	};
}
