import { and, eq, sql } from "drizzle-orm";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema/organizations";
import { workAttempts } from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import { workDelegationAncestors } from "./child-delegation-tree";
import { WorkControlError } from "./factory-validation";

export const WORK_RISK_RANK: Record<WorkItem["riskLevel"], number> = {
	low: 0,
	medium: 1,
	high: 2,
	critical: 3,
};

/** Admission still checks the child's own executor, resources and money. Only acceptance authority descends. */
export async function inheritedChildAuthority(
	db: DbQueryClient,
	item: WorkItem,
	executor?: { type: string; id: string },
	now = new Date().toISOString(),
) {
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeOrganizations = coreTable(db, organizations);

	if (!item.metadata?.childDelegation) return false;
	const ancestors = await workDelegationAncestors(db, item);
	const attempts = await db
		.select()
		.from(storeWorkAttempts)
		.where(
			and(
				eq(storeWorkAttempts.orgId, item.orgId),
				eq(storeWorkAttempts.runtimeState, "running"),
				sql`${storeWorkAttempts.expiresAt}>${now}`,
				anyIds(
					db,
					storeWorkAttempts.id,
					ancestors
						.slice(0, -1)
						.map(
							(child) =>
								(
									child.metadata?.childDelegation as
										| { parentAttemptId?: string }
										| undefined
								)?.parentAttemptId ?? "",
						),
				),
			),
		);
	for (let i = 0; i < ancestors.length - 1; i++) {
		const child = ancestors[i]!;
		const parent = ancestors[i + 1]!;
		const grant = child.metadata?.childDelegation as
			| {
					parentAttemptId?: string;
					parentRevision?: string;
					approvalMode?: ApprovalMode;
			  }
			| undefined;
		if (
			!grant ||
			grant.parentRevision !== parent.admissionSpecRevision ||
			!["accepted", "completed"].includes(parent.disposition)
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"The parent's delegation grant changed",
			);
		const attempt = attempts.find(
			(row) => row.id === grant.parentAttemptId && row.workItemId === parent.id,
		);
		if (
			!attempt?.admissionId ||
			(executor &&
				parent.metadata?.laneExecution === undefined &&
				(attempt.executorType !== executor.type ||
					attempt.executorId !== executor.id))
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Child executor is outside the parent's admitted authority",
			);
		if (
			WORK_RISK_RANK[child.riskLevel] > WORK_RISK_RANK[parent.riskLevel] ||
			child.requiredCapabilities.some(
				(c) => !parent.requiredCapabilities.includes(c),
			) ||
			child.requiredAuthorities.some(
				(c) => !parent.requiredAuthorities.includes(c),
			)
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Child Work exceeds its parent's authority",
			);
		if (grant.approvalMode !== "auto") return false;
	}
	const org = (
		await db
			.select({ metadata: storeOrganizations.metadata })
			.from(storeOrganizations)
			.where(eq(storeOrganizations.id, item.orgId))
			.limit(1)
	)[0];
	const root = ancestors.at(-1)!;
	const lane = root.metadata?.laneExecution as
		| { maxDelegationDepth?: number }
		| undefined;
	if (
		ancestors.length - 1 >
		(lane?.maxDelegationDepth ?? WORK_DELEGATION_DEFAULTS.maxDelegationDepth)
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Work delegation depth exhausted",
		);
	return (
		(org?.metadata?.workDelegation?.approvalMode ??
			WORK_DELEGATION_DEFAULTS.approvalMode) === "auto"
	);
}
