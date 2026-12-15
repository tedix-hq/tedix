import { and, eq, getColumns, type Table } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkActorType,
	type WorkItem,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";

export const ACTIVE_ATTEMPT_STATES = [
	"queued",
	"running",
	"waiting",
	"retrying",
] as const;

export const RUN_STOP_HOLD_REASON =
	"Someone asked to stop this run. Choose a runner to start the task again.";

export function isRunStopHeld(
	item: Pick<WorkItem, "dispatchState" | "metadata">,
) {
	const plan = item.metadata?.laneDispatch;
	return (
		item.dispatchState === "held" &&
		plan != null &&
		typeof plan === "object" &&
		!Array.isArray(plan) &&
		plan.reason === RUN_STOP_HOLD_REASON
	);
}

export type WorkActor = {
	type: WorkActorType;
	id: string;
	sessionId?: string;
	/**
	 * A verified owner delegation (the organization's lead-agent setting): the
	 * actor completes on behalf of this owner, fenced to the settled Attempt
	 * named by `attemptId`. Set only by the authorization layer after it
	 * re-checks the policy and the Attempt's settled commit.
	 */
	delegatedCompletion?: {
		onBehalfOf: { type: "user" | "tedi"; id: string };
		attemptId: string;
	};
};

export type WorkExecutor = {
	type: "human" | "tedi" | "external_agent";
	id: string;
};

export class WorkFactoryError extends Error {
	constructor(
		readonly code:
			| "NOT_FOUND"
			| "NOT_READY"
			| "INVALID_INPUT"
			| "STALE_ATTEMPT"
			| "ATTEMPT_PAUSED"
			| "ACCEPTANCE_REQUIRED"
			| "EVIDENCE_REQUIRED"
			| "INDEPENDENT_REVIEW_REQUIRED"
			| "EVIDENCE_CONFLICT",
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "WorkFactoryError";
	}
}

/** The stored columns named by `stored`, taken from the selected store's table. */
export function selectedStoredColumns<T extends Table, S extends object>(
	db: object,
	table: T,
	stored: S,
): S {
	const columns = getColumns(coreTable(db, table)) as Record<string, unknown>;
	return Object.fromEntries(
		Object.keys(stored).map((key) => [key, columns[key]]),
	) as S;
}

export function selectScopedWorkItem(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
) {
	const items = coreTable(db, workItems);
	return db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
		.from(items)
		.where(and(eq(items.orgId, orgId), eq(items.id, workItemId)))
		.limit(1);
}

export async function getScopedWorkItem(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
): Promise<WorkItem> {
	const [item] = await selectScopedWorkItem(db, orgId, workItemId);
	return requireScopedWorkItem(item, workItemId);
}

export function requireScopedWorkItem(
	item: WorkItem | undefined,
	workItemId: string,
) {
	if (!item) {
		throw new WorkFactoryError(
			"NOT_FOUND",
			`Work Item ${workItemId} was not found`,
		);
	}
	return normalizeWorkItemRow(item);
}
