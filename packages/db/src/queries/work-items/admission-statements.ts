import { jsonRead, pgTextArray } from "../../core-store/pg-sql";
import { capApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import {
	LaneExecutionPolicySchema,
	WORK_DELEGATION_DEFAULTS,
	type LaneExecutionPolicy,
} from "@tedix/api-contract/schemas/lane-execution";
import { and, eq, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workBudgetEnvelopes,
	workCaseItems,
	workItems,
	workResourcePools,
	workResourceRequirements,
} from "../../schema-pg/tables/work";
import { CREDIT_BUDGET_CURRENCY } from "../../schema/work-budget";
import {
	WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
	type Eligibility,
} from "./admissions";

export function buildRequirementsStatement(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; at: string },
) {
	return db
		.select({
			resourceKey: workResourceRequirements.resourceKey,
			quantity: workResourceRequirements.quantity,
			poolId: workResourcePools.id,
			poolVersion: workResourcePools.version,
			capacity: workResourcePools.capacity,
			reserved:
				sql<number>`COALESCE((SELECT SUM(r.quantity) FROM work_resource_reservations r WHERE r.org_id=${p.orgId} AND r.pool_id="work_resource_pools"."id" AND r.state='active' AND r.expires_at>${p.at}),0)`
					.mapWith(Number)
					.as("reserved"),
		})
		.from(workResourceRequirements)
		.leftJoin(
			workResourcePools,
			and(
				eq(workResourcePools.orgId, workResourceRequirements.orgId),
				eq(workResourcePools.resourceKey, workResourceRequirements.resourceKey),
				eq(workResourcePools.enabled, true),
			),
		)
		.where(
			and(
				eq(workResourceRequirements.orgId, p.orgId),
				eq(workResourceRequirements.workItemId, p.workItemId),
			),
		)
		.limit(WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP + 1);
}
export function buildApplicableEnvelopesStatement(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		ancestorIds?: string[];
		projectId: string | SQL | null;
		at: string;
	},
) {
	return db
		.select({
			id: workBudgetEnvelopes.id,
			version: workBudgetEnvelopes.version,
			scopeType: workBudgetEnvelopes.scopeType,
			scopeId: workBudgetEnvelopes.scopeId,
			mode: workBudgetEnvelopes.mode,
			limitMicros: workBudgetEnvelopes.limitMicros,
			reservationMicros: workBudgetEnvelopes.reservationMicros,
			committed:
				sql<number>`COALESCE((SELECT SUM(CASE WHEN r.state='consumed' THEN COALESCE(r.consumed_micros,r.amount_micros) ELSE r.amount_micros END) FROM work_budget_reservations r WHERE r.org_id=${p.orgId} AND r.envelope_id="work_budget_envelopes"."id" AND (r.state='consumed' OR (r.state='active' AND r.expires_at>${p.at}))),0)`
					.mapWith(Number)
					.as("committed"),
		})
		.from(workBudgetEnvelopes)
		.where(
			and(
				eq(workBudgetEnvelopes.orgId, p.orgId),
				eq(workBudgetEnvelopes.enabled, true),
				// Credit budgets are enforced by the organization wallet as credits are spent.
				ne(workBudgetEnvelopes.currency, CREDIT_BUDGET_CURRENCY),
				or(
					and(
						eq(workBudgetEnvelopes.scopeType, "organization"),
						eq(workBudgetEnvelopes.scopeId, p.orgId),
					),
					and(
						eq(workBudgetEnvelopes.scopeType, "work_item"),
						sql`${workBudgetEnvelopes.scopeId} = ANY(${pgTextArray([p.workItemId, ...(p.ancestorIds ?? [])])}::text[])`,
					),
					p.projectId
						? and(
								eq(workBudgetEnvelopes.scopeType, "project"),
								eq(workBudgetEnvelopes.scopeId, p.projectId),
							)
						: undefined,
					and(
						eq(workBudgetEnvelopes.scopeType, "case"),
						sql`EXISTS (SELECT 1 FROM ${workCaseItems} admission_case WHERE admission_case.org_id=${p.orgId} AND admission_case.work_item_id=${p.workItemId} AND admission_case.case_id=${workBudgetEnvelopes.scopeId})`,
					),
				),
			),
		)
		.limit(WORK_ADMISSION_BUDGET_ENVELOPE_CAP + 1);
}

const LANE_ANCESTRY_EDGE_CAP = 10;
const LANE_ANCESTRY_DEPTH_REFUSAL =
	"Lane ancestry exceeds the admission depth cap";

export const CHECK_ANCESTRY_DEPTH_DETAIL = `This Check is more than ${LANE_ANCESTRY_EDGE_CAP} parent links deep and cannot start. Ask the accountable owner to arrange independent verification of the same result and record the evidence on the original Work. If that Work is waiting on this Check and allows human approval, an organization owner or admin can switch its review to Approval so the accountable owner can decide based on the evidence`;

/** Predict the hard depth refusal for Checks in read-only, paginated queries. */
export function checkExceedsLaneAncestryDepth(item: typeof workItems) {
	return sql<boolean>`${sql`CASE
		WHEN ${item.reviewOfWorkItemId} IS NOT NULL
			AND ${jsonRead(item.metadata, ["reviewStep"])} = 'check'
			AND ${item.parentWorkItemId} IS NOT NULL
		THEN EXISTS (
			WITH RECURSIVE check_ancestry(next_id, depth, seen) AS (
				SELECT ${item.parentWorkItemId}, 0, ARRAY[${item.id}]
				UNION ALL
				SELECT ancestor.parent_work_item_id, chain.depth + 1, chain.seen || ancestor.id
				FROM check_ancestry chain
				JOIN work_items ancestor ON ancestor.id = chain.next_id
					AND ancestor.org_id = ${item.orgId}
				WHERE chain.depth < ${LANE_ANCESTRY_EDGE_CAP}
					AND NOT (chain.next_id = ANY(chain.seen))
			)
			SELECT 1 FROM check_ancestry
			WHERE depth = ${LANE_ANCESTRY_EDGE_CAP}
				AND next_id IS NOT NULL AND NOT (next_id = ANY(seen))
		)
		ELSE false
	END`}`;
}

/** Parent links, not caller-declared depth, determine the delegation boundary. */
export async function loadLanePolicy(
	db: DbQueryClient,
	item: Eligibility["item"],
): Promise<{ policy?: LaneExecutionPolicy; rejection?: string }> {
	type Node = Pick<
		Eligibility["item"],
		"id" | "parentWorkItemId" | "metadata" | "delegationDepth" | "maxAttempts"
	>;
	const nodes: Node[] = [item];
	const seen = new Set([item.id]);
	let parentId = item.parentWorkItemId;
	while (parentId) {
		if (seen.has(parentId))
			return { rejection: "Lane ancestry contains a cycle" };
		// The existing policy permits at most ten delegation edges.
		if (nodes.length > LANE_ANCESTRY_EDGE_CAP)
			return { rejection: LANE_ANCESTRY_DEPTH_REFUSAL };
		const parent = (
			await db
				.select({
					id: workItems.id,
					parentWorkItemId: workItems.parentWorkItemId,
					metadata: workItems.metadata,
					delegationDepth: workItems.delegationDepth,
					maxAttempts: workItems.maxAttempts,
				})
				.from(workItems)
				.where(and(eq(workItems.orgId, item.orgId), eq(workItems.id, parentId)))
				.limit(1)
		)[0];
		if (!parent)
			return { rejection: "Lane ancestor is missing from this organization" };
		nodes.push(parent);
		seen.add(parent.id);
		parentId = parent.parentWorkItemId;
	}
	let inherited: LaneExecutionPolicy | undefined;
	let depth = -1;
	for (const node of nodes.reverse()) {
		if (node.metadata?.laneExecution === undefined) {
			if (inherited)
				return {
					rejection: "Delegated Work must retain its ancestor lane policy",
				};
			continue;
		}
		const parsed = LaneExecutionPolicySchema.safeParse({
			...(node.metadata.laneExecution as object),
			delegationDepth: node.delegationDepth,
			maxAttempts: node.maxAttempts,
		});
		if (!parsed.success) return { rejection: "Invalid lane execution policy" };
		const policy = parsed.data;
		depth++;
		if (policy.delegationDepth !== depth || depth > policy.maxDelegationDepth)
			return {
				rejection:
					"Lane delegation depth does not match its ancestry or is exhausted",
			};
		if (
			inherited &&
			(policy.maxDelegationDepth > inherited.maxDelegationDepth ||
				policy.maxAttempts > inherited.maxAttempts ||
				(policy.maxDescendants ?? WORK_DELEGATION_DEFAULTS.maxDescendants) >
					(inherited.maxDescendants ??
						WORK_DELEGATION_DEFAULTS.maxDescendants) ||
				capApprovalMode(
					policy.approvalMode ?? "auto",
					inherited.approvalMode ?? "auto",
				) !== (policy.approvalMode ?? "auto") ||
				policy.executors.some(
					(e) =>
						!inherited!.executors.some(
							(allowed) =>
								allowed.principalType === e.principalType &&
								allowed.principalId === e.principalId &&
								allowed.resourceKey === e.resourceKey &&
								allowed.costMicros === e.costMicros &&
								e.capabilities.every((c) => allowed.capabilities.includes(c)),
						),
				) ||
				policy.makerResourceKey !== inherited.makerResourceKey ||
				policy.reservedSlots < inherited.reservedSlots ||
				inherited.sharedResourceKeys.some(
					(key) => !policy.sharedResourceKeys.includes(key),
				) ||
				inherited.budgetEnvelopeIds.some(
					(id) => !policy.budgetEnvelopeIds.includes(id),
				))
		)
			return { rejection: "Delegated Work weakens its ancestor lane controls" };
		inherited = policy;
	}
	return { policy: inherited };
}
