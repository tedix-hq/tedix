import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workItems,
	workItemStoredColumns,
	type WorkItem,
} from "../../schema/work-items";
import { laneEnvironmentFailure } from "./attempt-limit";
import { selectedStoredColumns } from "./factory-state";
import { WorkControlError } from "./factory-validation";
import { normalizeWorkItemRow } from "./normalization";

export function workTreeContains(
	orgId: string | SQLWrapper,
	rootId: string | SQLWrapper,
	itemId: SQL,
) {
	return sql`${itemId} IN (WITH RECURSIVE tree(id) AS (
		SELECT tree_root.id FROM work_items tree_root WHERE tree_root.org_id=${orgId} AND tree_root.id=${rootId}
		UNION SELECT child.id FROM work_items child JOIN tree ON child.parent_work_item_id=tree.id WHERE child.org_id=${orgId}
	) SELECT id FROM tree)`;
}

export async function workDelegationAncestors(
	db: DbQueryClient,
	item: WorkItem,
) {
	const items = coreTable(db, workItems);
	const rows =
		item.parentWorkItemId && item.metadata?.childDelegation
			? await db
					.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
					.from(items)
					.where(
						and(
							eq(items.orgId, item.orgId),
							sql`${items.id} IN (
				WITH RECURSIVE ancestry(id, depth) AS (
					SELECT ${item.parentWorkItemId}, 1
					UNION ALL SELECT parent.parent_work_item_id, ancestry.depth + 1
					FROM work_items parent JOIN ancestry ON parent.id=ancestry.id
					WHERE parent.org_id=${item.orgId} AND ancestry.depth<=10 AND parent.parent_work_item_id IS NOT NULL
				) SELECT id FROM ancestry
			)`,
						),
					)
			: [];
	const byId = new Map(rows.map((row) => [row.id, normalizeWorkItemRow(row)]));
	const ancestors = [item];
	while (
		ancestors.at(-1)!.parentWorkItemId &&
		ancestors.at(-1)!.metadata?.childDelegation
	) {
		const parent = byId.get(ancestors.at(-1)!.parentWorkItemId!);
		if (
			!parent ||
			ancestors.some((node) => node.id === parent.id) ||
			ancestors.length > 10
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Invalid Work delegation ancestry",
			);
		ancestors.push(parent);
	}
	return ancestors;
}

export function rootAttemptBudgetAvailable(
	db: object,
	orgId: string | SQLWrapper,
	rootId: string | SQLWrapper,
	now: string,
) {
	// The delegation-root partial index is ported to Postgres, so the direct
	// EXISTS scans only delegated rows on both stores. The predicate must stay
	// org-wide rather than bound to the parent tree: reparenting or detaching a
	// delegated row leaves its recorded delegation_root_id outside that tree,
	// and pre-cutover copies may carry the same shape.
	const delegatedExists = sql`EXISTS (SELECT 1 FROM work_items delegated WHERE delegated.org_id=${orgId} AND delegated.delegation_root_id=${rootId})`;
	const metadata = sql`root_attempt.metadata`;
	const counted = sql`(root_attempt.outcome IS NULL OR root_attempt.outcome NOT IN ('cancelled','rejected','waiting_on_user'))
		AND NOT (root_attempt.executor_type = 'external_agent'
			AND coalesce(${jsonRead(db, metadata, ["lane"], "boolean")} = true, false)
			AND CASE root_attempt.outcome
				WHEN 'expired' THEN true
				WHEN 'failed' THEN (${laneEnvironmentFailure(db, metadata)})
				ELSE root_attempt.outcome IS NULL AND coalesce(root_attempt.expires_at <= ${now}, false)
			END)`;
	const cap = sql`COALESCE((SELECT budget_root.max_attempts FROM work_items budget_root WHERE budget_root.org_id=${orgId} AND budget_root.id=${rootId}),${WORK_DELEGATION_DEFAULTS.maxAttempts})
		+ (SELECT COUNT(*) FROM work_events WHERE org_id=${orgId} AND work_item_id=${rootId} AND event_type='lane.attempt_granted')`;
	// A childless root's tree is at most the root itself, so its own Attempts
	// under the cap prove the tree count is too. Checking that first keeps the
	// common leaf admission off the org-wide delegated lookup, which a store
	// without the delegation-root index answers by scanning work_items.
	const childlessUnderCap = sql`(NOT EXISTS (SELECT 1 FROM work_items root_child WHERE root_child.org_id=${orgId} AND root_child.parent_work_item_id=${rootId})
		AND (SELECT COUNT(*) FROM work_attempts root_attempt WHERE root_attempt.org_id=${orgId} AND root_attempt.work_item_id=${rootId} AND ${counted}) < ${cap})`;
	return sql`(${childlessUnderCap} OR (NOT ${delegatedExists}) OR ((SELECT COUNT(*) FROM work_attempts root_attempt
		WHERE root_attempt.org_id=${orgId} AND ${workTreeContains(orgId, rootId, sql`root_attempt.work_item_id`)}
		AND ${counted})
		< ${cap}))`;
}
