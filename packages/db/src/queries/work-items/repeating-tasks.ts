/**
 * Tasks that repeat. The rule sits on the open copy, so there is never more
 * than one: completing it files the next, and a day that passes unanswered
 * moves the same copy to the newest due day. A person's task waits for them; a
 * tedi's is started on its due day by the API's repeating-tasks job.
 */
import {
	currentRepeatDay,
	dayIn,
	moveDay,
	nextRepeatDay,
	repeatHandoff,
	repeatStart,
	type SavedRepeatHandoff,
	type TaskRepeat,
	taskRepeat,
	tediRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	like,
	lte,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { anyIds } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { getProjectByIdForOrganization } from "../projects/crud";
import { selectedStoredColumns, type WorkActor } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { resolveWorkItemPurpose } from "./purpose";
import { REPEATING_TASK_ACTOR } from "./repeating-task-actor";
import { acceptWorkItem } from "./work-item-accept";
import { createWorkItem } from "./work-item-create";
import { getWorkItemsByIds } from "./work-item-reads";
import { lifecycleEventInsert } from "./work-item-lifecycle-statements";
import { updateWorkItemSpecification } from "./work-item-specification";

const DAY_MS = 86_400_000;
const PAGE = 200;
const repeats = sql`jsonb_typeof(${workItems.metadata} -> 'repeats') = 'object'`;
const series = sql`(${workItems.metadata} ->> 'repeatSeries')`;
/** The database's word for `tediRepeat`. */
const tediRepeats = and(
	eq(workItems.executorType, "tedi"),
	sql`${series} IS NOT NULL`,
);
const copyRepeats = and(
	repeats,
	or(eq(workItems.executorType, "human"), tediRepeats),
);

/** One copy has one next copy: its id follows from the copy before it. */
async function nextCopyId(workItemId: string): Promise<string> {
	return copyId(`repeating-task:${workItemId}`);
}

async function copyId(seed: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
	).slice(0, 16);
	digest[6] = (digest[6]! & 0x0f) | 0x80;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0"));
	return [
		hex.slice(0, 4),
		hex.slice(4, 6),
		hex.slice(6, 8),
		hex.slice(8, 10),
		hex.slice(10),
	]
		.map((part) => part.join(""))
		.join("-");
}

/** The start date keeps its distance from the due date. */
function movedStart(item: WorkItem, due: string): string | undefined {
	const byTedi = tediRepeat(item);
	if (byTedi) return repeatStart(byTedi.repeat, due);
	if (!item.startAt || !item.dueDate) return undefined;
	const lead =
		(Date.parse(item.dueDate.slice(0, 10)) -
			Date.parse(item.startAt.slice(0, 10))) /
		DAY_MS;
	return `${moveDay(due, -Math.max(0, lead))}T00:00:00.000Z`;
}

type Copy = {
	id: string;
	dueDate: string;
	startAt: string | undefined;
	executorId: string;
	text?: Pick<SavedRepeatHandoff, "description" | "doneLooksLike">;
	/** The rule and where the copy comes from; no prior results or approvals. */
	metadata: NonNullable<WorkItem["metadata"]>;
	actor: WorkActor;
	now: Date;
};

/**
 * Files and accepts a copy of a finished task, once: same text, people,
 * project and doer. Null when its project is no longer active.
 */
async function fileCopy(
	db: DbClient,
	done: WorkItem,
	copy: Copy,
): Promise<WorkItem | null> {
	if (!done.acceptanceContract) return null;
	const project = done.projectId
		? await getProjectByIdForOrganization(db, done.orgId, done.projectId)
		: null;
	if (project && project.status !== "active") return null;
	const { id } = copy;
	const createdAt = copy.now.toISOString();
	let [next] = await getWorkItemsByIds(db, { orgId: done.orgId, ids: [id] });
	if (!next) {
		const purpose = await resolveWorkItemPurpose(db, {
			orgId: done.orgId,
			now: createdAt,
			objectiveId: done.objectiveId ?? undefined,
			workClass:
				done.objectiveId || !done.workClass || done.workClass === "objective"
					? undefined
					: done.workClass,
			project: project
				? { key: project.key, objectiveId: project.objectiveId }
				: null,
		});
		try {
			next = await createWorkItem(db, {
				id,
				orgId: done.orgId,
				createdBy: copy.actor,
				title: done.title,
				description: copy.text?.description ?? done.description ?? undefined,
				workKind: done.workKind,
				riskLevel: done.riskLevel,
				reviewPolicy: done.reviewPolicy,
				approvalReviewerId: done.reviewerId ?? undefined,
				requiredCapabilities: done.requiredCapabilities,
				requiredAuthorities: done.requiredAuthorities,
				priority: done.priority,
				accountableOwnerType: done.accountableOwnerType ?? undefined,
				accountableOwnerId: done.accountableOwnerId ?? undefined,
				stewardType: done.stewardType ?? undefined,
				stewardId: done.stewardId ?? undefined,
				objectiveId: purpose.objectiveId ?? undefined,
				workClass: purpose.workClass,
				purposeExceptionExpiresAt:
					purpose.purposeExceptionExpiresAt ?? undefined,
				projectId: done.projectId ?? undefined,
				workspaceId: done.workspaceId ?? undefined,
				executorType: done.executorType ?? "human",
				executorId: copy.executorId,
				dueDate: copy.dueDate,
				startAt: copy.startAt,
				durationDays: done.durationDays ?? undefined,
				metadata: copy.metadata,
				createdAt,
			});
		} catch (error) {
			// Two at the same moment: the other one filed it.
			[next] = await getWorkItemsByIds(db, { orgId: done.orgId, ids: [id] });
			if (!next) throw error;
		}
	}
	if (next.disposition !== "proposed") return next;
	return await acceptWorkItem(db, {
		orgId: next.orgId,
		workItemId: next.id,
		acceptanceContract: {
			version: 1,
			doneLooksLike:
				copy.text?.doneLooksLike ?? done.acceptanceContract.doneLooksLike,
		},
		actor: copy.actor,
		acceptedAt: createdAt,
		expectedWorkItemVersion: next.version,
		allowMissingProject: !next.projectId,
	});
}

/** Files and accepts the next copy of a completed repeating task, once. */
export async function fileNextCopy(
	db: DbClient,
	done: WorkItem,
	now: Date,
): Promise<WorkItem | null> {
	const repeat = taskRepeat(done.metadata);
	const byTedi = tediRepeat(done);
	if (
		!repeat ||
		done.disposition !== "completed" ||
		(done.executorType !== "human" && !byTedi)
	)
		return null;
	const today = dayIn(repeat.timeZone, now);
	const due = done.dueDate?.slice(0, 10);
	const handoff =
		done.executorType === "human" ? repeatHandoff(done.metadata) : undefined;
	const handoffFrom = handoff ? done.id : done.metadata?.repeatHandoffFrom;
	// Done early or on time, the next one follows the due day; done late, today.
	const after = "cron" in repeat && due && due > today ? due : today;
	const dueDate = handoff?.firstDue ?? nextRepeatDay(repeat, after);
	return fileCopy(db, done, {
		id: await nextCopyId(done.id),
		dueDate,
		startAt: handoff ? `${dueDate}T00:00:00.000Z` : movedStart(done, dueDate),
		executorId: done.executorId ?? "human",
		text: handoff,
		metadata: {
			repeats: handoff?.repeats ?? repeat,
			repeatsSetBy: done.metadata?.repeatsSetBy ?? null,
			repeatOf: done.id,
			...(handoff ? { firstAfterHandoff: true } : {}),
			...(typeof handoffFrom === "string"
				? { repeatHandoffFrom: handoffFrom }
				: {}),
			...(typeof done.metadata?.repeatSeries === "string"
				? { repeatSeries: done.metadata.repeatSeries }
				: {}),
			...(byTedi ? { onlyExecutor: true } : {}),
			...(byTedi?.paused ? { repeatsPaused: true } : {}),
		},
		actor: REPEATING_TASK_ACTOR,
		now,
	});
}

/** The first copy of a finished task that a person has its tedi do again. */
export async function repeatFinishedTediTask(
	db: DbClient,
	done: WorkItem,
	rule: {
		repeat: TaskRepeat;
		dueDate: string;
		tediId: string;
		/** The newest task of the series, so a repeated click files one copy. */
		newestRunId: string;
		setBy: string;
		now: Date;
	},
): Promise<WorkItem | null> {
	return fileCopy(db, done, {
		id: await copyId(`repeat-again:${done.id}:${rule.newestRunId}`),
		dueDate: rule.dueDate,
		startAt: repeatStart(rule.repeat, rule.dueDate),
		executorId: rule.tediId,
		metadata: {
			repeats: rule.repeat,
			repeatsSetBy: rule.setBy,
			repeatOf: done.id,
			repeatSeries: repeatSeriesOf(done),
			onlyExecutor: true,
		},
		actor: { type: "user", id: rule.setBy },
		now: rule.now,
	});
}

/** The task a series began with: the task itself until it has been repeated. */
export function repeatSeriesOf(
	item: Pick<WorkItem, "id" | "metadata">,
): string {
	const known = item.metadata?.repeatSeries;
	return typeof known === "string" ? known : item.id;
}

/** A page of the tasks of one series, newest first, down to the one it began with. */
export async function listRepeatRuns(
	db: DbQueryClient,
	params: {
		orgId: string;
		series: string;
		limit: number;
		cursor?: { at: string; id: string };
	},
) {
	const { cursor, limit } = params;
	const rows = await db
		.select({
			id: workItems.id,
			dueDate: workItems.dueDate,
			disposition: workItems.disposition,
			handedInAt: workItems.handedInAt,
			completedAt: workItems.completedAt,
			createdAt: workItems.createdAt,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				or(eq(workItems.id, params.series), eq(series, params.series)),
				cursor
					? sql`(${workItems.createdAt}, ${workItems.id}) < (${cursor.at}, ${cursor.id})`
					: undefined,
			),
		)
		.orderBy(desc(workItems.createdAt), desc(workItems.id))
		.limit(limit + 1);
	const last = rows.length > limit ? rows[limit - 1] : undefined;
	return {
		runs: rows.slice(0, limit).map(({ createdAt: _createdAt, ...run }) => run),
		nextCursor: last ? { at: last.createdAt, id: last.id } : null,
	};
}

const notPaused = sql`(${workItems.metadata} -> 'repeatsPaused') IS DISTINCT FROM 'true'::jsonb`;

/** A run under way keeps its task as it is. */
const noLiveRun = (db: DbQueryClient, at: string) =>
	notExists(
		db
			.select({ one: sql`1` })
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, workItems.orgId),
					eq(workAttempts.workItemId, workItems.id),
					inArray(workAttempts.runtimeState, [
						"queued",
						"running",
						"waiting",
						"retrying",
					]),
					or(isNull(workAttempts.expiresAt), gt(workAttempts.expiresAt, at)),
				),
			),
	);

/** Save the handoff and its audit event together, before the last old task completes. */
export async function saveRepeatHandoff(
	db: DbQueryClient,
	item: WorkItem,
	plan: Omit<SavedRepeatHandoff, "nextId">,
	actor: WorkActor,
	at: string,
): Promise<WorkItem | undefined> {
	const nextId = await nextCopyId(item.id);
	const [rows] = await db.batch([
		db
			.update(workItems)
			.set({
				metadata: { ...item.metadata, repeatHandoff: { ...plan, nextId } },
				updatedAt: at,
				version: item.version + 1,
			})
			.where(
				and(
					eq(workItems.orgId, item.orgId),
					eq(workItems.id, item.id),
					eq(workItems.version, item.version),
					eq(workItems.disposition, "accepted"),
					eq(workItems.executorType, "human"),
					isNull(workItems.handedInAt),
					noLiveRun(db, at),
				),
			)
			.returning(selectedStoredColumns(workItems, workItemStoredColumns)),
		lifecycleEventInsert(db, {
			orgId: item.orgId,
			workItemId: item.id,
			disposition: "accepted",
			expectedVersion: item.version + 1,
			after: sql`${workItems.metadata} -> 'repeatHandoff' ->> 'requestId' = ${plan.requestId}`,
			eventType: "work.repeat_handoff_confirmed",
			actor,
			occurredAt: at,
			payload: {
				nextId,
				periodStart: plan.periodStart,
				firstDue: plan.firstDue,
			},
		}),
	]);
	return rows[0] ? normalizeWorkItemRow(rows[0]) : undefined;
}

/** Whether a run of this task is under way. */
export async function hasLiveRun(
	db: DbQueryClient,
	item: Pick<WorkItem, "id" | "orgId">,
): Promise<boolean> {
	const idle = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, item.orgId),
				eq(workItems.id, item.id),
				noLiveRun(db, new Date().toISOString()),
			),
		)
		.limit(1);
	return idle.length === 0;
}

/** Moves a missed open copy to the day it is due now. */
async function catchUp(
	db: DbQueryClient,
	item: WorkItem,
	now: Date,
): Promise<boolean> {
	const repeat = taskRepeat(item.metadata);
	const due = item.dueDate?.slice(0, 10);
	if (
		!repeat ||
		!due ||
		repeatHandoff(item.metadata) ||
		item.metadata?.firstAfterHandoff === true
	)
		return false;
	const current = currentRepeatDay(repeat, due, dayIn(repeat.timeZone, now));
	if (current === due) return false;
	await updateWorkItemSpecification(db, {
		orgId: item.orgId,
		workItemId: item.id,
		actor: REPEATING_TASK_ACTOR,
		expectedWorkItemVersion: item.version,
		dueDate: current,
		startAt: movedStart(item, current),
		updatedAt: now.toISOString(),
	});
	return true;
}

/**
 * Across organizations: moves missed copies on, and files the next copy of any
 * completed one that has none yet (a task can also be completed by an agent, or
 * the first try can fail).
 */
export async function continueRepeatingTasks(
	db: DbClient,
	now: Date,
): Promise<{ moved: number; filed: number; failed: number }> {
	const counts = { moved: 0, filed: 0, failed: 0 };
	const at = now.toISOString();
	const since = new Date(now.getTime() - 2 * DAY_MS).toISOString();
	const successor = alias(workItems, "handoff_successor");
	// A point lookup avoids hashing the entire Work table on each sweep.
	const filedSuccessorOrg = db
		.select({ orgId: successor.orgId })
		.from(successor)
		.where(
			and(
				eq(
					successor.id,
					sql`${workItems.metadata} -> 'repeatHandoff' ->> 'nextId'`,
				),
				ne(successor.disposition, "proposed"),
			),
		)
		.limit(1);
	const pendingHandoff = and(
		sql`${workItems.metadata} -> 'repeatHandoff' ->> 'nextId' IS NOT NULL`,
		sql`(${filedSuccessorOrg}) IS DISTINCT FROM ${workItems.orgId}`,
	);
	let afterId: string | undefined;
	for (;;) {
		const rows = await db
			.select(selectedStoredColumns(workItems, workItemStoredColumns))
			.from(workItems)
			.where(
				and(
					copyRepeats,
					or(
						and(
							eq(workItems.disposition, "accepted"),
							isNull(workItems.handedInAt),
							isNotNull(workItems.dueDate),
							notPaused,
							noLiveRun(db, at),
						),
						and(
							eq(workItems.disposition, "completed"),
							or(gt(workItems.completedAt, since), pendingHandoff),
						),
					),
					afterId ? gt(workItems.id, afterId) : undefined,
				),
			)
			.orderBy(asc(workItems.id))
			.limit(PAGE);
		const items = rows.map(normalizeWorkItemRow);
		const finished = items.filter((item) => item.disposition === "completed");
		const nextIds = new Map(
			await Promise.all(
				finished.map(
					async (item) => [item.id, await nextCopyId(item.id)] as const,
				),
			),
		);
		const settled = new Set<string>();
		for (const orgId of new Set(finished.map((item) => item.orgId)))
			for (const next of await getWorkItemsByIds(db, {
				orgId,
				ids: finished
					.filter((item) => item.orgId === orgId)
					.map((item) => nextIds.get(item.id)!),
			}))
				if (next.disposition !== "proposed") settled.add(next.id);
		for (const item of items) {
			try {
				if (item.disposition === "accepted") {
					if (await catchUp(db, item, now)) counts.moved += 1;
				} else if (!settled.has(nextIds.get(item.id)!)) {
					if (await fileNextCopy(db, item, now)) counts.filed += 1;
				}
			} catch (error) {
				// The next tick tries again; one task never holds up the others.
				counts.failed += 1;
				console.warn("[repeating-tasks] could not continue a task", {
					workItemId: item.id,
					error: error instanceof Error ? error.name : "unknown",
				});
			}
		}
		if (rows.length < PAGE) return counts;
		afterId = items.at(-1)!.id;
	}
}

/** Open repeating tasks of one organization, soonest first. */
export async function listRepeatingTasks(
	db: DbQueryClient,
	params: {
		orgId: string;
		excludeProjectId?: string;
		limit: number;
		offset: number;
	},
): Promise<WorkItem[]> {
	const rows = await db
		.select(selectedStoredColumns(workItems, workItemStoredColumns))
		.from(workItems)
		.where(
			and(
				copyRepeats,
				eq(workItems.orgId, params.orgId),
				eq(workItems.disposition, "accepted"),
				params.excludeProjectId
					? or(
							isNull(workItems.projectId),
							ne(workItems.projectId, params.excludeProjectId),
						)
					: undefined,
			),
		)
		.orderBy(asc(workItems.dueDate), asc(workItems.id))
		.limit(params.limit)
		.offset(params.offset);
	return rows.map(normalizeWorkItemRow);
}

/**
 * A tedi is started once for each due day, so a run that failed is tried again
 * on the next one. The comment with this ending records that start.
 */
export function repeatOccurrence(
	item: Pick<WorkItem, "executorType" | "metadata" | "dueDate">,
): string | null {
	return tediRepeat(item) && item.dueDate ? item.dueDate.slice(0, 10) : null;
}

/** Across organizations: tedis' tasks whose day has come and that nobody started. */
export async function listTediTasksToStart(
	db: DbQueryClient,
	params: { now: Date; limit: number },
): Promise<WorkItem[]> {
	const at = params.now.toISOString();
	const started = db
		.select({ one: sql`1` })
		.from(workItemComments)
		.where(
			eq(
				workItemComments.id,
				sql`${workItems.id} || ':proposal-start:' || left(${workItems.dueDate}, 10)`,
			),
		);
	const rows = await db
		.select(selectedStoredColumns(workItems, workItemStoredColumns))
		.from(workItems)
		.where(
			and(
				repeats,
				tediRepeats,
				eq(workItems.disposition, "accepted"),
				isNull(workItems.handedInAt),
				lte(workItems.startAt, at),
				sql`${workItems.dispatchState} IS DISTINCT FROM 'held'`,
				notPaused,
				notExists(started),
				noLiveRun(db, at),
			),
		)
		.orderBy(asc(workItems.startAt), asc(workItems.id))
		.limit(params.limit);
	return rows.map(normalizeWorkItemRow);
}

/** What the newest start of each task answered; a repeating one has several. */
export async function latestStartReceipts(
	db: DbQueryClient,
	params: { orgId: string; workItemIds: string[] },
) {
	const rows = params.workItemIds.length
		? await db
				.select({
					workItemId: workItemComments.workItemId,
					metadata: workItemComments.metadata,
					createdAt: workItemComments.createdAt,
				})
				.from(workItemComments)
				.where(
					and(
						eq(workItemComments.orgId, params.orgId),
						anyIds(workItemComments.workItemId, params.workItemIds),
						eq(workItemComments.authorType, "system"),
						eq(workItemComments.authorId, "work-proposal"),
						like(workItemComments.id, "%:proposal-started%"),
					),
				)
				.orderBy(asc(workItemComments.createdAt))
		: [];
	// The newest comes last and wins.
	return new Map(rows.map((row) => [row.workItemId, row]));
}
