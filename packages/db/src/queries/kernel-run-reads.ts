import {
	and,
	getColumns,
	desc,
	eq,
	inArray,
	isNull,
	lt,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { getLogStores } from "../log-stores";
import type { DbClient } from "../client";
import { pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import {
	chatDispatchIdempotency,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "../schema-pg/tables/kernel";
import { KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS } from "../schema/runtime-event-ledgers";
import {
	kernelRuntimeRunColumns,
	type KernelRuntimeRun,
} from "./kernel-runtime-runs";

function epochSeconds(value: SQLWrapper) {
	return sql`floor(extract(epoch FROM ${value}::timestamptz))::bigint`;
}

export async function getKernelRuntimeRun(
	db: DbClient,
	input: { id: string; organizationId: string },
): Promise<KernelRuntimeRun | undefined> {
	const [row] = await db
		.select(kernelRuntimeRunColumns)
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

/**
 * True when no run of this conversation is older than the events' keep
 * window. Runs stay in the main store and a run's events are written at or
 * after it, so retention cannot have moved any of them to the logs stores
 * yet: a read of this conversation's run events needs the main store only.
 */
export async function kernelConversationStartedInKeepWindow(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string },
): Promise<boolean> {
	const cutoff = new Date(
		Date.now() - KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS * 86_400_000,
	).toISOString();
	const [older] = await db
		.select({ id: kernelRuntimeRuns.id })
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.conversationId, input.conversationId),
				lt(kernelRuntimeRuns.createdAt, cutoff),
			),
		)
		.limit(1);
	return !older;
}

/** Whether a conversation has a run, or one that this coding agent asked for. */
export async function hasKernelRunInConversation(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		askedByAgentId?: string;
	},
): Promise<boolean> {
	const rows = await db
		.select({ id: kernelRuntimeRuns.id })
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.conversationId, input.conversationId),
				input.askedByAgentId === undefined
					? undefined
					: sql`${kernelRuntimeRuns.metadata} -> 'askedChat' ->> 'agentId' = ${input.askedByAgentId}`,
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** The organization that holds a run id, from any organization. Run ids are
 * global, so a caller-chosen id must be checked before it is reused. */
export async function getKernelRuntimeRunOrganizationId(
	db: DbClient,
	id: string,
): Promise<string | null> {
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
	const rows = await db
		.select({ runId: chatDispatchIdempotency.runId })
		.from(chatDispatchIdempotency)
		.where(
			and(
				eq(chatDispatchIdempotency.tediId, input.tediId),
				// Match ASCII case only, as with the original idempotency lookup.
				sql`translate(${chatDispatchIdempotency.idempotencyKey}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${`${input.homeRunId}:%`}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`,
				isNull(chatDispatchIdempotency.runId),
			),
		)
		.limit(1);
	return rows.length > 0;
}

function runStatusQuery(
	db: DbClient,
	input: { id: string; organizationId: string },
) {
	return db
		.select({ status: kernelRuntimeRuns.status })
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
			),
		)
		.limit(1);
}

export async function getKernelRuntimeRunStatus(
	db: DbClient,
	input: { id: string; organizationId: string },
): Promise<KernelRuntimeRun["status"] | undefined> {
	const [row] = await runStatusQuery(db, input);
	return row?.status;
}

// A run's events cannot predate the run. Only older runs can need a merge
// across stores. Recheck the cutoff on each poll, including long waits.
export async function readCurrentRunEventPage(
	db: DbClient,
	run: Pick<KernelRuntimeRun, "id" | "organizationId" | "createdAt">,
	input: {
		offset: number;
		limit: number;
		receiptKinds: readonly (typeof kernelRuntimeEvents.$inferSelect.kind)[];
		receiptLimit: number;
	},
) {
	const stores = getLogStores(db);
	if (
		stores &&
		!(
			Date.parse(run.createdAt) >
			Date.now() - KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS * 86_400_000
		)
	)
		return null;
	const main = stores?.main ?? db;
	const events = kernelRuntimeEvents;
	const scope = and(
		eq(events.organizationId, run.organizationId),
		eq(events.runId, run.id),
	);
	// Match the binary tie-breaker used when merging archived pages.
	const id = sql`${events.id} collate "C"`;
	const selectEvents = (receipt: boolean) =>
		main
			.select({
				...getColumns(events),
				isReceipt: sql<boolean>`${receipt}::boolean`.as("is_receipt"),
			})
			.from(events);
	const page = selectEvents(false)
		.where(scope)
		.orderBy(events.createdAt, id)
		.limit(input.limit)
		.offset(input.offset);
	const latest = selectEvents(true)
		// bound-params: the run events route supplies five fixed RUN_EVENT_RECEIPT_KINDS.
		.where(and(scope, inArray(events.kind, input.receiptKinds)))
		.orderBy(desc(events.createdAt), desc(id))
		.limit(input.receiptLimit);
	const matches = page.unionAll(latest).as("matches");
	const state = runStatusQuery(main, run).as("state");
	// Keep a status row even when neither selection found events.
	const result = await main
		.select()
		.from(state)
		.leftJoin(matches, sql`true`)
		.orderBy(matches.createdAt, sql`${matches.id} collate "C"`);
	const rows: (typeof events.$inferSelect)[] = [];
	const receipts: (typeof events.$inferSelect)[] = [];
	for (const { matches: event } of result) {
		if (!event?.id) continue;
		const { isReceipt, ...row } = event;
		(isReceipt ? receipts : rows).push(row);
	}
	return {
		rows,
		receipts: receipts.reverse(),
		status: result[0]?.state.status,
	};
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
	const conditions = [
		eq(kernelRuntimeRuns.organizationId, input.organizationId),
		...(input.conversationId
			? [eq(kernelRuntimeRuns.conversationId, input.conversationId)]
			: []),
		// bound-params: delegated child-run refs of ONE Home run / conversation
		...(input.childRunIds
			? [
					sql`${kernelRuntimeRuns.childRunId} = ANY(${pgTextArray(input.childRunIds)}::text[])`,
				]
			: []),
	];
	const base = db
		.select(kernelRuntimeRunColumns)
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
	const { metadata } = kernelRuntimeRuns;
	const homeWorkOrder = sql`jsonb_typeof(${metadata} #> '{homeDelegation,workOrder}') = 'object'`;
	return db
		.select(kernelRuntimeRunColumns)
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.status, "requires_approval"),
				input.kind === "home_delegation"
					? homeWorkOrder
					: sql`(${homeWorkOrder} OR ${metadata} #>> '{delegationWorkOrder,kind}' = 'workstation.attach')`,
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
	return db
		.select(kernelRuntimeRunColumns)
		.from(kernelRuntimeRuns)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				input.dueIds ? inArray(kernelRuntimeRuns.id, input.dueIds) : undefined,
				inArray(kernelRuntimeRuns.status, ["queued", "running"]),
				sql`${kernelRuntimeRuns.delegatedTediId} IS NOT NULL`,
				sql`${kernelRuntimeRuns.childRunId} IS NOT NULL`,
				// Rows carry both ISO and SQLite CURRENT_TIMESTAMP spellings.
				sql`${epochSeconds(sql`coalesce(${kernelRuntimeRuns.startedAt}, ${kernelRuntimeRuns.createdAt})`)} < ${epochSeconds(sql`${input.before}`)}`,
				sql`${epochSeconds(kernelRuntimeRuns.updatedAt)} < ${epochSeconds(sql`${input.before}`)}`,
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
				sql`${epochSeconds(kernelRuntimeRuns.updatedAt)} >= ${epochSeconds(sql`${input.updatedSince}`)}`,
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
				sql`${kernelRuntimeRuns.id} = ANY(${pgTextArray([...new Set(input.ids)])}::text[])`,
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
	const [row] = await db
		.select(kernelRuntimeRunColumns)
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
	const [row] = await db
		.select(kernelRuntimeRunColumns)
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
