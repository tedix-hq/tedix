import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, jsonRead, jsonType } from "../core-store/dialect";
import {
	type KernelRuntimeRun,
	kernelRuntimeRuns,
	kernelRuntimeRunStoredColumns,
	kernelWakeQueue,
	type KernelWakeQueue,
} from "../schema/cognitive-runtime";

export type KernelWakeCursor = Pick<KernelWakeQueue, "queuedAt" | "id">;

export async function hasPendingKernelWake(
	db: DbClient,
	organizationId: string,
): Promise<boolean> {
	const table = coreTable(db, kernelWakeQueue);
	const [row] = await db
		.select({ id: table.id })
		.from(table)
		.where(and(eq(table.organizationId, organizationId), isNull(table.ackedAt)))
		.limit(1);
	return row !== undefined;
}

export async function listPendingKernelWakes(
	db: DbClient,
	input: {
		organizationId: string;
		limit: number;
		after?: KernelWakeCursor;
		receipt?: { conversationId: string; rowIds: string[] };
	},
) {
	const table = coreTable(db, kernelWakeQueue);
	const { after, receipt } = input;
	if (receipt) {
		const rows = await db
			.select()
			.from(table)
			.where(
				and(
					eq(table.organizationId, input.organizationId),
					eq(table.parentConversationId, receipt.conversationId),
					isNull(table.ackedAt),
					anyIds(db, table.id, receipt.rowIds),
				),
			);
		const order = new Map(receipt.rowIds.map((id, index) => [id, index]));
		return rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
	}
	return db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				isNull(table.ackedAt),
				after &&
					sql`(${table.queuedAt}, ${table.id}) > (${after.queuedAt}, ${after.id})`,
			),
		)
		.orderBy(asc(table.queuedAt), asc(table.id))
		.limit(input.limit);
}

/** Recover in-flight turns created before the kernel persisted receipts in its DO. */
export async function findLegacyKernelWakeReceipt(
	db: DbClient,
	input: { organizationId: string; conversationId: string; rowIds: string[] },
): Promise<{ runId: string; rowIds: string[] } | null> {
	const table = coreTable(db, kernelRuntimeRuns);
	const ids = jsonRead(db, table.runtimeMetadata, ["inboxWakeRowIds"], "json");
	const array = sql`CASE WHEN ${jsonType(db, table.runtimeMetadata, ["inboxWakeRowIds"])} = 'array' THEN ${ids} END`;
	const elements =
		coreStore(db) === "postgres"
			? sql`jsonb_array_elements_text(${array})`
			: sql`json_each(${array})`;
	const [row] = await db
		.select({ runId: table.id, runtimeMetadata: table.runtimeMetadata })
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.conversationId, input.conversationId),
				inArray(table.status, ["running", "queued", "completed"]),
				sql`${jsonRead(db, table.metadata, ["source"])} = 'kernel.inboxWakeAlarm'`,
				sql`EXISTS (SELECT 1 FROM ${elements} AS wake_row WHERE ${anyIds(db, sql`wake_row.value`, input.rowIds)})`,
			),
		)
		.orderBy(desc(table.updatedAt), asc(table.id))
		.limit(1);
	const rowIds = row?.runtimeMetadata?.inboxWakeRowIds;
	return row && Array.isArray(rowIds)
		? {
				runId: row.runId,
				rowIds: rowIds.filter((id): id is string => typeof id === "string"),
			}
		: null;
}

export async function acknowledgeKernelWake(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		ids: string[];
		ackedAt: string;
	},
): Promise<void> {
	if (input.ids.length === 0) return;
	const table = coreTable(db, kernelWakeQueue);
	await db
		.update(table)
		.set({ ackedAt: input.ackedAt })
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.parentConversationId, input.conversationId),
				anyIds(db, table.id, input.ids),
				isNull(table.ackedAt),
			),
		);
}

export async function failActiveKernelRun(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		progressDetail: string;
		now: string;
	},
): Promise<boolean> {
	const table = coreTable(db, kernelRuntimeRuns);
	const rows = await db
		.update(table)
		.set({
			status: "failed",
			progressLabel: "Model unavailable",
			progressDetail: input.progressDetail,
			completedAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(table.id, input.id),
				eq(table.organizationId, input.organizationId),
				inArray(table.status, ["running", "queued"]),
			),
		)
		.returning({ id: table.id });
	return rows.length > 0;
}

export async function listKernelRunsByStatus(
	db: DbClient,
	input: {
		organizationId: string;
		statuses: KernelRuntimeRun["status"][];
		limit: number;
	},
) {
	const table = coreTable(db, kernelRuntimeRuns);
	return db
		.select(kernelRuntimeRunStoredColumns)
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				// bound-params: subset of the closed KernelRuntimeRun status enum
				inArray(table.status, input.statuses),
			),
		)
		.orderBy(asc(table.updatedAt))
		.limit(input.limit);
}

export async function getKernelRunForRecovery(
	db: DbClient,
	input: { id: string; organizationId: string },
) {
	const table = coreTable(db, kernelRuntimeRuns);
	const [row] = await db
		.select(kernelRuntimeRunStoredColumns)
		.from(table)
		.where(
			and(
				eq(table.id, input.id),
				eq(table.organizationId, input.organizationId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function transitionKernelRunForRecovery(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		expectedStatus: KernelRuntimeRun["status"];
		patch: Partial<typeof kernelRuntimeRuns.$inferInsert>;
	},
): Promise<boolean> {
	const table = coreTable(db, kernelRuntimeRuns);
	const rows = await db
		.update(table)
		.set(input.patch)
		.where(
			and(
				eq(table.id, input.id),
				eq(table.organizationId, input.organizationId),
				eq(table.status, input.expectedStatus),
			),
		)
		.returning({ id: table.id });
	return rows.length > 0;
}

/**
 * Claim a stale Home run for a same-run re-drive. Unlike the status-only
 * recovery transition, this refuses a run that was routed, delegated or held
 * for a delegation decision after the caller read it, so the patch can never
 * overwrite a route or delegation that settled concurrently.
 */
export async function claimUnroutedKernelRunForRedrive(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		expectedStatus: KernelRuntimeRun["status"];
		patch: Pick<
			typeof kernelRuntimeRuns.$inferInsert,
			"updatedAt" | "metadata"
		>;
	},
): Promise<boolean> {
	const table = coreTable(db, kernelRuntimeRuns);
	const rows = await db
		.update(table)
		.set(input.patch)
		.where(
			and(
				eq(table.id, input.id),
				eq(table.organizationId, input.organizationId),
				eq(table.status, input.expectedStatus),
				isNull(table.delegatedTediId),
				isNull(table.childRunId),
				// 'null' is the stored "route not decided yet" marker; an absent key proves nothing.
				sql`${jsonType(db, table.metadata, ["kernelRoute"])} = 'null'`,
				sql`coalesce(${jsonType(db, table.metadata, ["homeDelegation"])}, 'null') = 'null'`,
			),
		)
		.returning({ id: table.id });
	return rows.length > 0;
}
