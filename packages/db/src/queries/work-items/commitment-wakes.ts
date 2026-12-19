import {
	and,
	asc,
	eq,
	inArray,
	isNull,
	isNotNull,
	lt,
	lte,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonParameter, jsonRead } from "../../core-store/dialect";
import { chunkForBoundParams } from "../../utils/batch";
import {
	platformCronCheckpoints,
	platformCronExecutions,
} from "../../schema/platform-cron-executions";
import {
	commitmentWakeOutbox,
	type CommitmentWakeSource,
} from "../../schema/commitment-wake-outbox";
import { type CommitmentChange, binary } from "./commitment-changes";

export type CommitmentWakeCursor = NonNullable<
	typeof platformCronCheckpoints.$inferSelect.cursor
>;

const RETRY_PREFIX = "commitment-wakes:retry:";

/** A stored page cursor that is absent or strictly before the next one. */
function cursorBefore(
	db: object,
	column: SQLWrapper,
	cursor: CommitmentWakeCursor,
): SQL {
	const field = (name: string) => binary(db, jsonRead(db, column, [name]));
	return sql`(${column} IS NULL OR (${field("changedAt")}, ${field("key")}, ${field("tediId")}) < (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId}))`;
}

/** Retry pointers reuse the scan checkpoint store; the events remain canonical. */
export async function retainCommitmentWakePage(
	db: DbClient,
	through: string,
	cursor: CommitmentWakeCursor | null,
): Promise<void> {
	await db
		.insert(coreTable(db, platformCronCheckpoints))
		.values({
			scheduleId: `${RETRY_PREFIX}${through}:${JSON.stringify(cursor)}`,
			through,
			cursor,
		})
		.onConflictDoNothing();
}

export async function listCommitmentWakeRetryPages(db: DbClient) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	return db
		.select()
		.from(checkpoints)
		.where(
			sql`${binary(db, checkpoints.scheduleId)} >= ${RETRY_PREFIX} AND ${binary(db, checkpoints.scheduleId)} < ${RETRY_PREFIX + "~"}`,
		)
		.orderBy(binary(db, checkpoints.scheduleId))
		.limit(10);
}

export async function removeCommitmentWakeRetryPage(
	db: DbClient,
	scheduleId: string,
) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	await db.delete(checkpoints).where(eq(checkpoints.scheduleId, scheduleId));
}

export async function getCommitmentWakeCursor(
	db: DbClient,
	after: string,
): Promise<CommitmentWakeCursor | null> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	const [row] = await db
		.select({ cursor: checkpoints.cursor })
		.from(checkpoints)
		.where(
			sql`${checkpoints.scheduleId} = 'commitment-wakes' AND ${checkpoints.through} = ${after}`,
		)
		.limit(1);
	return row?.cursor ?? null;
}

export async function advanceCommitmentWakeCursor(
	db: DbClient,
	after: string,
	cursor: CommitmentWakeCursor,
): Promise<void> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	await db.update(checkpoints).set({ cursor }).where(sql`
		${checkpoints.scheduleId} = 'commitment-wakes' AND ${checkpoints.through} = ${after}
		AND ${cursorBefore(db, checkpoints.cursor, cursor)}`);
}

export async function lastCommitmentWakeCheckpoint(
	db: DbClient,
): Promise<string | null> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	const executions = coreTable(db, platformCronExecutions);
	const [cursor] = await db
		.select()
		.from(checkpoints)
		.where(eq(checkpoints.scheduleId, "commitment-wakes"))
		.limit(1);
	if (cursor) return cursor.through;
	const [row] = await db
		.select({
			successful: sql<
				string | null
			>`max(CASE WHEN ${executions.status} = 'success' THEN ${executions.scheduledAt} END)`.as(
				"successful",
			),
			firstFire: sql<string | null>`min(${executions.scheduledAt})`.as(
				"firstFire",
			),
		})
		.from(executions)
		.where(eq(executions.scheduleId, "commitment-wakes"));
	const legacy = row?.successful ?? row?.firstFire;
	if (!legacy) return null;
	// Success covered the eligible boundary; a first failed fire also owes its initial window.
	const eligible =
		Math.floor((Date.parse(legacy) - 30_000) / 120_000) * 120_000;
	return new Date(eligible - (row?.successful ? 0 : 120_000)).toISOString();
}

export async function advanceCommitmentWakeCheckpoint(
	db: DbClient,
	through: string,
): Promise<void> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	await db
		.insert(checkpoints)
		.values({ scheduleId: "commitment-wakes", through })
		.onConflictDoUpdate({
			target: checkpoints.scheduleId,
			set: { through, cursor: null },
			setWhere: sql`${checkpoints.through} < ${through}`,
		});
}

export type CommitmentWakeDueRow = typeof commitmentWakeOutbox.$inferSelect;

function commitmentWakeSource(change: CommitmentChange): {
	sourceKind: CommitmentWakeSource;
	sourceId: string;
} {
	const prefix = change.key.slice(0, change.key.indexOf(":"));
	const kinds: Record<string, CommitmentWakeSource> = {
		work: "work_event",
		approval: "work_approval",
		"tedi-approval": "tedi_approval",
		interaction: "interaction_response",
		"interaction-overdue": "interaction",
		"interaction-idle": "interaction",
		factory: "gadget",
		skill: "skill",
		memory: "memory",
	};
	const sourceKind = kinds[prefix] ?? "work_item";
	return {
		sourceKind,
		sourceId:
			sourceKind === "work_event" || sourceKind === "interaction_response"
				? change.key.slice(prefix.length + 1)
				: change.objectId,
	};
}

/** Same identity as the atomic writer triggers, including overdue/idle crossings. */
export async function retainCommitmentWakeChanges(
	db: DbClient,
	changes: CommitmentChange[],
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	const rows = changes.map((change) => {
		const source = commitmentWakeSource(change);
		const changeKey =
			source.sourceKind === "gadget" || source.sourceKind === "skill"
				? change.key
				: null;
		return {
			id: `${source.sourceKind}:${source.sourceId}:${change.changedAt}${changeKey ? `:${changeKey}` : ""}`,
			changeKey,
			kind: "commitment_wake" as const,
			orgId: change.orgId,
			...source,
			dueAt: change.changedAt,
			nextSendAt: new Date(Date.parse(change.changedAt) + 30_000).toISOString(),
		};
	});
	// Stay below D1's 100-parameter limit, including the revision key.
	for (let at = 0; at < rows.length; at += 10)
		await db
			.insert(outbox)
			.values(rows.slice(at, at + 10))
			.onConflictDoNothing();
}

function commitmentWakeEnvironment(
	outbox: typeof commitmentWakeOutbox,
	environment: string,
) {
	return sql`(${outbox.sourceKind} NOT IN ('gadget', 'skill')
		OR (${outbox.sourceKind} = 'gadget' AND EXISTS (SELECT 1 FROM os_gadget_executions g WHERE g.id = ${outbox.sourceId} AND g.organization_id = ${outbox.orgId} AND g.runtime_environment = ${environment}))
		OR (${outbox.sourceKind} = 'skill' AND EXISTS (SELECT 1 FROM skill_runs s WHERE s.id = ${outbox.sourceId} AND s.organization_id = ${outbox.orgId} AND s.runtime_environment = ${environment})))`;
}

export async function listDueCommitmentWakes(
	db: DbClient,
	now: string,
	environment: string,
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	return db
		.select()
		.from(outbox)
		.where(
			and(
				isNull(outbox.completedAt),
				lte(outbox.nextSendAt, now),
				commitmentWakeEnvironment(outbox, environment),
			),
		)
		.orderBy(outbox.nextSendAt, outbox.id)
		.limit(25);
}

export async function getDueCommitmentWake(
	db: DbClient,
	id: string,
	environment: string,
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	const [row] = await db
		.select()
		.from(outbox)
		.where(
			and(
				eq(outbox.id, id),
				isNull(outbox.completedAt),
				commitmentWakeEnvironment(outbox, environment),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function recordCommitmentWakesQueued(
	db: DbClient,
	ids: string[],
	now: string,
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	for (const chunk of chunkForBoundParams(ids, 50))
		await db
			.update(outbox)
			.set({ nextSendAt: new Date(Date.parse(now) + 600_000).toISOString() })
			.where(and(isNull(outbox.completedAt), inArray(outbox.id, chunk)));
}

export async function recordCommitmentWakeProgress(
	db: DbClient,
	row: CommitmentWakeDueRow,
	cursor: CommitmentWakeCursor | null,
	now: string,
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	const [updated] = await db
		.update(outbox)
		.set(cursor ? { cursor } : { completedAt: now })
		.where(
			and(
				eq(outbox.id, row.id),
				isNull(outbox.completedAt),
				// A session wake widened since this read still owes its new events.
				eq(outbox.dueAt, row.dueAt),
				// A duplicate queue delivery cannot move the page cursor backwards.
				cursor
					? cursorBefore(db, outbox.cursor, cursor)
					: row.cursor
						? sql`${outbox.cursor} = ${jsonParameter(db, row.cursor)}`
						: isNull(outbox.cursor),
			),
		)
		.returning({ id: outbox.id });
	return Boolean(updated);
}

const SESSION_WAKE_PREFIX = "commitment_session:";

/** One pending row per tedi session carries Work events it was too busy to hear. */
export function isCommitmentSessionWake(row: Pick<CommitmentWakeDueRow, "id">) {
	return row.id.startsWith(SESSION_WAKE_PREFIX);
}

/**
 * Folds one Work event into its session's wake. The window widens to cover
 * the oldest and newest folded events; a completed row starts a new window.
 */
export async function coalesceCommitmentSessionWake(
	db: DbClient,
	params: { orgId: string; tediId: string; changedAt: string; now: string },
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	const { orgId, tediId, changedAt, now } = params;
	const pending = sql`${outbox.completedAt} IS NULL`;
	await db
		.insert(outbox)
		.values({
			id: `${SESSION_WAKE_PREFIX}${orgId}:${tediId}`,
			kind: "commitment_wake",
			orgId,
			sourceKind: "work_event",
			sourceId: tediId,
			dueAt: changedAt,
			nextSendAt: now,
			// Every change at or after the oldest folded event.
			cursor: { changedAt, key: "", tediId: "" },
		})
		.onConflictDoUpdate({
			target: outbox.id,
			set: {
				dueAt: sql`CASE WHEN ${pending} AND ${binary(db, outbox.dueAt)} > ${changedAt} THEN ${outbox.dueAt} ELSE excluded.due_at END`,
				cursor: sql`CASE WHEN ${pending} AND ${outbox.cursor} IS NOT NULL AND ${binary(db, jsonRead(db, outbox.cursor, ["changedAt"]))} <= ${changedAt} THEN ${outbox.cursor} ELSE excluded.cursor END`,
				nextSendAt: sql`CASE WHEN ${pending} THEN ${outbox.nextSendAt} ELSE excluded.next_send_at END`,
				completedAt: null,
			},
		});
}

export async function pruneCommitmentWakeReceipts(
	db: DbClient,
	before: string,
) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	const expired = db
		.select({ id: outbox.id })
		.from(outbox)
		.where(and(isNotNull(outbox.completedAt), lt(outbox.completedAt, before)))
		.orderBy(asc(outbox.completedAt))
		.limit(100);
	// bound-params: SQL subquery with a fixed cutoff and limit, independent of row count.
	await db.delete(outbox).where(inArray(outbox.id, expired));
}
