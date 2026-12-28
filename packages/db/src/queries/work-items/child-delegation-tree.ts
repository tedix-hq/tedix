import { jsonRead } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import type { DbQueryClient } from "../../query-client";
import { workItemStoredColumns, type WorkItem } from "../../schema/work-items";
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
	const items = workItems;
	const rows =
		item.parentWorkItemId && item.metadata?.childDelegation
			? await db
					.select(selectedStoredColumns(workItems, workItemStoredColumns))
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

/** Runs counted against the limit a root shares with its delegated Work. */
export interface RunLimitUsage {
	used: number;
	limit: number;
}

/** Whether any Work was delegated under this root; only then is its limit shared. */
export function hasDelegatedWork(
	orgId: string | SQLWrapper,
	rootId: string | SQLWrapper,
) {
	return sql`EXISTS (SELECT 1 FROM work_items delegated WHERE delegated.org_id=${orgId} AND delegated.delegation_root_id=${rootId})`;
}

function rootAttemptBudget(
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
	const delegatedExists = hasDelegatedWork(orgId, rootId);
	const metadata = sql`root_attempt.metadata`;
	const counted = sql`(root_attempt.outcome IS NULL OR root_attempt.outcome NOT IN ('cancelled','rejected','waiting_on_user'))
		AND NOT (root_attempt.executor_type = 'external_agent'
			AND coalesce(${jsonRead(metadata, ["lane"], "boolean")} = true, false)
			AND CASE root_attempt.outcome
				WHEN 'expired' THEN true
				WHEN 'failed' THEN (${laneEnvironmentFailure(db, metadata)})
				ELSE root_attempt.outcome IS NULL AND coalesce(root_attempt.expires_at <= ${now}, false)
			END)`;
	// A shared grant records how many runs it adds; every other grant adds one.
	const cap = sql`COALESCE((SELECT budget_root.max_attempts FROM work_items budget_root WHERE budget_root.org_id=${orgId} AND budget_root.id=${rootId}),${WORK_DELEGATION_DEFAULTS.maxAttempts})
		+ (SELECT COALESCE(SUM(COALESCE(${jsonRead(sql`grant_event.payload`, ["sharedRuns"], "number")}, 1)), 0) FROM work_events grant_event WHERE grant_event.org_id=${orgId} AND grant_event.work_item_id=${rootId} AND grant_event.event_type='lane.attempt_granted')`;
	// A childless root's tree is at most the root itself, so its own Attempts
	// under the cap prove the tree count is too. Checking that first keeps the
	// common leaf admission off the org-wide delegated lookup, which a store
	// without the delegation-root index answers by scanning work_items.
	const childlessUnderCap = sql`(NOT EXISTS (SELECT 1 FROM work_items root_child WHERE root_child.org_id=${orgId} AND root_child.parent_work_item_id=${rootId})
		AND (SELECT COUNT(*) FROM work_attempts root_attempt WHERE root_attempt.org_id=${orgId} AND root_attempt.work_item_id=${rootId} AND ${counted}) < ${cap})`;
	const used = sql`(SELECT COUNT(*) FROM work_attempts root_attempt
		WHERE root_attempt.org_id=${orgId} AND ${workTreeContains(orgId, rootId, sql`root_attempt.work_item_id`)}
		AND ${counted})`;
	return {
		available: sql`(${childlessUnderCap} OR (NOT ${delegatedExists}) OR (${used} < ${cap}))`,
		used,
		cap,
	};
}

export function rootAttemptBudgetAvailable(
	...args: Parameters<typeof rootAttemptBudget>
) {
	return rootAttemptBudget(...args).available;
}

/** Runs a grant must add for one more to start; a tree can be past its limit. */
export function rootRunShortfall(
	...args: Parameters<typeof rootAttemptBudget>
) {
	const { used, cap } = rootAttemptBudget(...args);
	return sql`(${used} - (${cap}) + 1)`;
}

/** The count once the shared limit refuses another run; NULL while it has room. */
export function rootRunLimitReached(
	...args: Parameters<typeof rootAttemptBudget>
) {
	const { available, used, cap } = rootAttemptBudget(...args);
	return sql<RunLimitUsage | null>`CASE WHEN NOT ${available}
		THEN jsonb_build_object('used', ${used}, 'limit', ${cap}) END`;
}
