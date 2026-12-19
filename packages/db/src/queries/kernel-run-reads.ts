import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { chatDispatchIdempotency as d1ChatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	jsonRead,
	jsonType,
	likeText,
	unixTime,
} from "../core-store/dialect";
import { kernelRunStoredColumns } from "./kernel-run-json";
import { type KernelRuntimeRun } from "./kernel-runtime-runs";

export async function getKernelRuntimeRun(
	db: DbClient,
	input: { id: string; organizationId: string },
): Promise<KernelRuntimeRun | undefined> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const [row] = await db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
			),
		)
		.limit(1);
	return row;
}

/** The organization that holds a run id, from any organization. Run ids are
 * global, so a caller-chosen id must be checked before it is reused. */
export async function getKernelRuntimeRunOrganizationId(
	db: DbClient,
	id: string,
): Promise<string | null> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const [row] = await db
		.select({ organizationId: kernelRuntimeRuns.organizationId })
		.from(kernelRuntimeRuns)
		.where(eq(kernelRuntimeRuns.id, id))
		.limit(1);
	return row?.organizationId ?? null;
}

export async function hasUnacceptedChatDispatch(
	db: DbClient,
	input: { tediId: string; homeRunId: string },
): Promise<boolean> {
	const chatDispatchIdempotency = coreTable(db, d1ChatDispatchIdempotency);
	const rows = await db
		.select({ runId: chatDispatchIdempotency.runId })
		.from(chatDispatchIdempotency)
		.where(
			and(
				eq(chatDispatchIdempotency.tediId, input.tediId),
				likeText(
					db,
					chatDispatchIdempotency.idempotencyKey,
					`${input.homeRunId}:%`,
				),
				isNull(chatDispatchIdempotency.runId),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export async function getKernelRuntimeRunStatus(
	db: DbClient,
	input: { id: string; organizationId: string },
): Promise<KernelRuntimeRun["status"] | undefined> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const [row] = await db
		.select({ status: kernelRuntimeRuns.status })
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
			),
		)
		.limit(1);
	return row?.status;
}

export async function listKernelRuntimeRuns(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId?: string;
		childRunIds?: string[];
		orderBy?: "created" | "updated" | "none";
		limit: number;
		offset?: number;
	},
): Promise<KernelRuntimeRun[]> {
	if (input.childRunIds?.length === 0) return [];
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const conditions = [
		eq(kernelRuntimeRuns.organizationId, input.organizationId),
		...(input.conversationId
			? [eq(kernelRuntimeRuns.conversationId, input.conversationId)]
			: []),
		// bound-params: delegated child-run refs of ONE Home run / conversation
		...(input.childRunIds
			? [anyIds(db, kernelRuntimeRuns.childRunId, input.childRunIds)]
			: []),
	];
	const base = db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(and(...conditions));
	const idOrder = desc(kernelRuntimeRuns.id);
	const { limit, offset, orderBy } = input;
	if (orderBy === "none") {
		return offset === undefined
			? base.limit(limit)
			: base.orderBy(idOrder).limit(limit).offset(offset);
	}
	const timestamp =
		orderBy === "created"
			? kernelRuntimeRuns.createdAt
			: kernelRuntimeRuns.updatedAt;
	const query = base.orderBy(desc(timestamp), idOrder).limit(limit);
	return offset === undefined ? query : query.offset(offset);
}

/** Stable cursor: resolving a row must not skip the next pending row. */
export async function listPendingDelegationRuns(
	db: DbClient,
	input: {
		organizationId: string;
		limit: number;
		cursor?: { at: string; id: string };
		kind?: "home_delegation";
		/** Only runs whose conversation belongs to this workspace. */
		workspaceId?: string;
	},
): Promise<KernelRuntimeRun[]> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.status, "requires_approval"),
				input.kind === "home_delegation"
					? sql`${jsonType(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder"])} = 'object'`
					: sql`(${jsonType(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder"])} = 'object' OR ${jsonRead(db, kernelRuntimeRuns.metadata, ["delegationWorkOrder", "kind"])} = 'workstation.attach')`,
				...(input.cursor
					? [
							sql`(${kernelRuntimeRuns.createdAt}, ${kernelRuntimeRuns.id}) < (${input.cursor.at}, ${input.cursor.id})`,
						]
					: []),
				...(input.workspaceId
					? [
							sql`${kernelRuntimeRuns.conversationId} IN (SELECT conversation_id FROM kernel_conversations WHERE organization_id = ${input.organizationId} AND workspace_id = ${input.workspaceId})`,
						]
					: []),
			),
		)
		.orderBy(desc(kernelRuntimeRuns.createdAt), desc(kernelRuntimeRuns.id))
		.limit(input.limit);
}

/**
 * Live delegated Home rows nobody has read lately, oldest first, across every
 * organization: queued or running, with a target tedi and child run, started
 * and last touched before `before`. The two-minute deadline sweep re-reads
 * their child evidence so a dispatch that never published, or a child that
 * outlived its deadline, ends with a visible reason even when no person or
 * client opens the conversation again.
 */
export async function listQuietDelegatedRuns(
	db: DbClient,
	input: { before: string; limit: number; dueIds?: string[] },
): Promise<KernelRuntimeRun[]> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				input.dueIds ? inArray(kernelRuntimeRuns.id, input.dueIds) : undefined,
				inArray(kernelRuntimeRuns.status, ["queued", "running"]),
				sql`${kernelRuntimeRuns.delegatedTediId} IS NOT NULL`,
				sql`${kernelRuntimeRuns.childRunId} IS NOT NULL`,
				// Rows carry both ISO and SQLite CURRENT_TIMESTAMP spellings.
				sql`${unixTime(db, sql`coalesce(${kernelRuntimeRuns.startedAt}, ${kernelRuntimeRuns.createdAt})`)} < ${unixTime(db, sql`${input.before}`)}`,
				sql`${unixTime(db, kernelRuntimeRuns.updatedAt)} < ${unixTime(db, sql`${input.before}`)}`,
			),
		)
		.orderBy(kernelRuntimeRuns.updatedAt, kernelRuntimeRuns.id)
		.limit(input.limit);
}

export interface CountActiveDelegatedRunsParams {
	organizationId: string;
	/** Ignore rows not touched since this ISO instant (stale, unsettled rows). */
	updatedSince: string;
}

/**
 * Live delegated load per target tedi: queued or running Home runs that
 * delegated to it. The org + status prefix of
 * `idx_kernel_runtime_runs_status_updated` bounds the scan to live rows.
 */
export async function countActiveDelegatedRunsByTedi(
	db: DbQueryClient,
	input: CountActiveDelegatedRunsParams,
): Promise<Map<string, number>> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const rows = await db
		.select({
			tediId: kernelRuntimeRuns.delegatedTediId,
			active: sql<number>`count(*)`.mapWith(Number),
		})
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				inArray(kernelRuntimeRuns.status, ["queued", "running"]),
				// Rows carry both ISO and SQLite CURRENT_TIMESTAMP spellings.
				sql`${unixTime(db, kernelRuntimeRuns.updatedAt)} >= ${unixTime(db, sql`${input.updatedSince}`)}`,
				sql`${kernelRuntimeRuns.delegatedTediId} IS NOT NULL`,
			),
		)
		.groupBy(kernelRuntimeRuns.delegatedTediId);
	return new Map(
		rows.flatMap((row) => (row.tediId ? [[row.tediId, row.active]] : [])),
	);
}

export async function listKernelRuntimeRunMetadata(
	db: DbClient,
	input: { organizationId: string; conversationId: string; limit: number },
): Promise<Array<Pick<KernelRuntimeRun, "metadata">>> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return db
		.select({ metadata: kernelRuntimeRuns.metadata })
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.conversationId, input.conversationId),
			),
		)
		.orderBy(desc(kernelRuntimeRuns.createdAt))
		.limit(input.limit);
}

export async function listKernelRuntimeRunObjectiveSourcesByIds(
	db: DbClient,
	input: { organizationId: string; ids: string[] },
): Promise<Array<Pick<KernelRuntimeRun, "id" | "metadata" | "preview">>> {
	if (input.ids.length === 0) return [];
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return db
		.select({
			id: kernelRuntimeRuns.id,
			metadata: kernelRuntimeRuns.metadata,
			preview: kernelRuntimeRuns.preview,
		})
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				anyIds(db, kernelRuntimeRuns.id, [...new Set(input.ids)]),
			),
		);
}

export async function findKernelRuntimeRunByChild(
	db: DbClient,
	input: {
		organizationId: string;
		delegatedTediId: string;
		childRunId: string;
	},
): Promise<KernelRuntimeRun | undefined> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const [row] = await db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.delegatedTediId, input.delegatedTediId),
				eq(kernelRuntimeRuns.childRunId, input.childRunId),
			),
		)
		.limit(1);
	return row;
}

export async function getDurableKernelRuntimeRun(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		delegatedTediId: string;
		childRunId: string;
	},
): Promise<KernelRuntimeRun | undefined> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const [row] = await db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.delegatedTediId, input.delegatedTediId),
				eq(kernelRuntimeRuns.childRunId, input.childRunId),
			),
		)
		.limit(1);
	return row;
}
