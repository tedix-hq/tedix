import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { KernelRuntimeRun } from "../schema/kernel-runtime-runs";
import { type KernelWakeQueue } from "../schema/kernel-child-run-coordination";
import { kernelRuntimeRuns, kernelWakeQueue } from "../schema-pg/tables/kernel";
import { anyIds, jsonType } from "../core-store/pg-sql";
import { kernelRunStoredColumns } from "./kernel-run-json";

export type KernelWakeCursor = Pick<KernelWakeQueue, "queuedAt" | "id">;

export async function hasPendingKernelWake(
	db: DbClient,
	organizationId: string,
): Promise<boolean> {
	const [row] = await db
		.select({ id: kernelWakeQueue.id })
		.from(kernelWakeQueue)
		.where(
			and(
				eq(kernelWakeQueue.organizationId, organizationId),
				isNull(kernelWakeQueue.ackedAt),
			),
		)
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
	const { after, receipt } = input;
	if (receipt) {
		const rows = await db
			.select()
			.from(kernelWakeQueue)
			.where(
				and(
					eq(kernelWakeQueue.organizationId, input.organizationId),
					eq(kernelWakeQueue.parentConversationId, receipt.conversationId),
					isNull(kernelWakeQueue.ackedAt),
					anyIds(kernelWakeQueue.id, receipt.rowIds),
				),
			);
		const order = new Map(receipt.rowIds.map((id, index) => [id, index]));
		return rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
	}
	return db
		.select()
		.from(kernelWakeQueue)
		.where(
			and(
				eq(kernelWakeQueue.organizationId, input.organizationId),
				isNull(kernelWakeQueue.ackedAt),
				after &&
					sql`(${kernelWakeQueue.queuedAt}, ${kernelWakeQueue.id}) > (${after.queuedAt}, ${after.id})`,
			),
		)
		.orderBy(asc(kernelWakeQueue.queuedAt), asc(kernelWakeQueue.id))
		.limit(input.limit);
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
	await db
		.update(kernelWakeQueue)
		.set({ ackedAt: input.ackedAt })
		.where(
			and(
				eq(kernelWakeQueue.organizationId, input.organizationId),
				eq(kernelWakeQueue.parentConversationId, input.conversationId),
				anyIds(kernelWakeQueue.id, input.ids),
				isNull(kernelWakeQueue.ackedAt),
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
	const rows = await db
		.update(kernelRuntimeRuns)
		.set({
			status: "failed",
			progressLabel: "Model unavailable",
			progressDetail: input.progressDetail,
			completedAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				inArray(kernelRuntimeRuns.status, ["running", "queued"]),
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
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
	return db
		.select(kernelRunStoredColumns())
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				// bound-params: subset of the closed KernelRuntimeRun status enum
				inArray(kernelRuntimeRuns.status, input.statuses),
			),
		)
		.orderBy(asc(kernelRuntimeRuns.updatedAt))
		.limit(input.limit);
}

export async function getKernelRunForRecovery(
	db: DbClient,
	input: { id: string; organizationId: string },
) {
	const [row] = await db
		.select(kernelRunStoredColumns())
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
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
	const rows = await db
		.update(kernelRuntimeRuns)
		.set(input.patch)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.status, input.expectedStatus),
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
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
	const rows = await db
		.update(kernelRuntimeRuns)
		.set(input.patch)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.status, input.expectedStatus),
				isNull(kernelRuntimeRuns.delegatedTediId),
				isNull(kernelRuntimeRuns.childRunId),
				// 'null' is the stored "route not decided yet" marker; an absent key proves nothing.
				sql`${jsonType(kernelRuntimeRuns.metadata, ["kernelRoute"])} = 'null'`,
				sql`coalesce(${jsonType(kernelRuntimeRuns.metadata, ["homeDelegation"])}, 'null') = 'null'`,
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
	return rows.length > 0;
}
