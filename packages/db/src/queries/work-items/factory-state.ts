import {
	isReopenedHold,
	REOPENED_HOLD_REASON,
} from "@tedix/api-contract/schemas/work-execution";
import { workItems } from "../../schema-pg/tables/work";
import { and, eq, getColumns, type Table } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkActorType } from "../../schema/work-item-enums";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";

export const ACTIVE_ATTEMPT_STATES = [
	"queued",
	"running",
	"waiting",
	"retrying",
] as const;

export const RUN_STOP_HOLD_REASON =
	"Someone asked to stop this run. Choose a runner to start the task again.";

/** The reason of a hold that only a person may lift: a stop or a reopen. */
export function personStartHold(
	item: Pick<WorkItem, "dispatchState" | "metadata">,
) {
	if (isReopenedHold(item)) return REOPENED_HOLD_REASON;
	const plan = item.metadata?.laneDispatch as { reason?: unknown } | null;
	return item.dispatchState === "held" && plan?.reason === RUN_STOP_HOLD_REASON
		? RUN_STOP_HOLD_REASON
		: undefined;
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
			| "ACCEPTANCE_REQUIRED",
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "WorkFactoryError";
	}
}

/** The columns of `table` named by `stored`. */
export function selectedStoredColumns<T extends Table, S extends object>(
	table: T,
	stored: S,
): S {
	const columns = getColumns(table) as Record<string, unknown>;
	return Object.fromEntries(
		Object.keys(stored).map((key) => [key, columns[key]]),
	) as S;
}

export function selectScopedWorkItem(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
) {
	const items = workItems;
	return db
		.select(selectedStoredColumns(workItems, workItemStoredColumns))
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
