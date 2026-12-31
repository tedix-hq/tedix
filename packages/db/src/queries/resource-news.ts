import {
	aliasedTable,
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { anyIds, jsonRead } from "../core-store/pg-sql";
import { announceUnreadChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import { userConfigs } from "../schema-pg/tables/organizations";
import {
	workAttempts,
	workCommentMentions,
	workEvents,
	workItemComments,
	workItems,
} from "../schema-pg/tables/work";
import {
	buildUpsertUserConfigStatement,
	getUserConfig,
	listUserConfigsByKeys,
} from "./user-configs";
import { REPEATING_TASK_ACTOR } from "./work-items/repeating-task-actor";
import type {
	ResourceNewsTarget,
	TaskDatesMoved,
} from "@tedix/api-contract/schemas/workspace-unread";
import type { WorkspaceUnreadScope } from "./workspace-unread";
import { batchNonEmpty } from "../utils/batch";

type Scope = WorkspaceUnreadScope;
type Choice = "default" | "follow" | "mute";
const taskNamespace = (org: string) => `os.task-news:${org}`;
const fileNamespace = (org: string) => `os.file-news:${org}`;
const inboxKindNamespace = (org: string) => `os.inbox-kind:${org}`;
const taskCommentKind = { type: "inbox_kind", kind: "task_comment" } as const;
const taskReadNamespace = (org: string) => `os.task-news-read:${org}`;
const taskInboxNamespace = (org: string) => `os.task-inbox-read:${org}`;
const allTasks = "all";
const newsTypes = ["comment", "work.completed", "work.cancelled"];
const assignedType = "work.assigned";
const sentBackType = "work.hand_in_sent_back";
const editedType = "work.specification_updated";
const acceptedType = "work.accepted";
const settledType = "attempt.settled";
const endedTypes = ["work.completed", "work.cancelled"];
const handoffTypes = [
	assignedType,
	acceptedType,
	sentBackType,
	editedType,
	...endedTypes,
];
/** Edits that change what the person has to do, not how the task is filed. */
const requestFields = [
	"title",
	"description",
	"doneLooksLike",
	"dueDate",
	"deadline",
];
/** A task given to someone long ago stays under Your tasks; it is no longer news. */
const HANDOFF_DAYS = 14;

function preferenceKey(scope: Scope, resource: ResourceNewsTarget) {
	if (resource.type === "inbox_kind")
		return {
			userId: scope.userId,
			namespace: inboxKindNamespace(scope.organizationId),
			key: resource.kind,
		};
	return {
		userId: scope.userId,
		namespace: (resource.type === "task" ? taskNamespace : fileNamespace)(
			scope.organizationId,
		),
		key: resource.id,
	};
}

function preference(value: unknown) {
	const fields = value as {
		choice?: unknown;
		after?: unknown;
		workspaceId?: unknown;
	} | null;
	const choice: Choice =
		fields?.choice === "follow" || fields?.choice === "mute"
			? fields.choice
			: "default";
	return {
		choice,
		after: typeof fields?.after === "number" ? fields.after : 0,
		workspaceId:
			typeof fields?.workspaceId === "string" ? fields.workspaceId : null,
	};
}

export async function getResourceNewsChoice(
	db: DbQueryClient,
	scope: Scope,
	resource: ResourceNewsTarget,
) {
	return preference(
		(await getUserConfig(db, preferenceKey(scope, resource)))?.value,
	).choice;
}

export async function setResourceNewsChoice(
	db: DbQueryClient,
	scope: Scope,
	resource: ResourceNewsTarget,
	choice: Choice,
	after: number,
) {
	const value = {
		choice,
		after,
		...(resource.type === "file" && { workspaceId: resource.workspaceId }),
	};
	await buildUpsertUserConfigStatement(
		db,
		{
			...preferenceKey(scope, resource),
			// With no previous kind setting, turning it on is already the default.
			value: resource.type === "inbox_kind" ? { ...value, after: 0 } : value,
		},
		resource.type === "inbox_kind" ? value : sql`excluded.value`,
		sql`${jsonRead(userConfigs.value, ["choice"])} is distinct from ${choice} OR
			${jsonRead(userConfigs.value, ["workspaceId"])} is distinct from ${resource.type === "file" ? resource.workspaceId : null}`,
	);
	announceUnreadChange(scope.organizationId, { userId: scope.userId });
}

export async function listFileNewsChoices(
	db: DbQueryClient,
	scope: Scope,
	ids: readonly string[],
) {
	const rows = await listUserConfigsByKeys(db, {
		userId: scope.userId,
		namespace: fileNamespace(scope.organizationId),
		keys: ids,
	});
	return new Map(rows.map(({ key, value }) => [key, preference(value)]));
}

export async function latestTaskNewsPosition(db: DbQueryClient) {
	const [latest] = await db
		.select({ sequence: workEvents.sequence })
		.from(workEvents)
		.orderBy(sql`${workEvents.sequence} desc`)
		.limit(1);
	return latest?.sequence ?? 0;
}

type TaskNewsEvent = Pick<
	typeof workEvents.$inferSelect,
	"id" | "workItemId" | "actorId" | "actorType" | "eventType" | "occurredAt"
> & { title: string };

function unreadInInbox(db: PostgresJsDatabase, scope: Scope) {
	const receipt = aliasedTable(userConfigs, "task_inbox_receipt");
	return notExists(
		db
			.select({ id: receipt.id })
			.from(receipt)
			.where(
				and(
					eq(receipt.userId, scope.userId),
					eq(receipt.namespace, taskInboxNamespace(scope.organizationId)),
					eq(receipt.key, workEvents.id),
				),
			),
	);
}

export async function listUnreadTaskNews(
	db: DbQueryClient,
	scope: Scope,
	limit: number,
): Promise<TaskNewsEvent[]> {
	const pg = db as unknown as PostgresJsDatabase;
	const event = workEvents;
	const read = aliasedTable(userConfigs, "task_news_read");
	const readAll = aliasedTable(userConfigs, "all_task_news_read");
	const commentPreference = aliasedTable(
		userConfigs,
		"inbox_comment_preference",
	);
	const commentKey = preferenceKey(scope, taskCommentKind);
	const ns = taskReadNamespace(scope.organizationId);
	// Page from the index of each followed task, not from the organization's
	// event history. The global page cannot need more than `limit` from any task.
	const recent = pg
		.select({
			id: event.id,
			actorId: event.actorId,
			actorType: event.actorType,
			eventType: event.eventType,
			occurredAt: event.occurredAt,
			sequence: event.sequence,
		})
		.from(event)
		.where(
			and(
				eq(event.orgId, scope.organizationId),
				eq(event.workItemId, userConfigs.key),
				inArray(event.eventType, newsTypes),
				// Filter before pagination, so muted comments can't crowd out task outcomes.
				or(
					ne(event.eventType, "comment"),
					sql`${jsonRead(commentPreference.value, ["choice"])} is distinct from 'mute'`,
				),
				unreadInInbox(pg, scope),
				sql`${event.sequence} > greatest(
					(${jsonRead(userConfigs.value, ["after"])})::bigint,
					(${jsonRead(read.value, ["after"])})::bigint,
					CASE WHEN ${event.eventType} = 'comment'
						THEN greatest((${jsonRead(read.value, ["commentsAfter"])})::bigint,
							(${jsonRead(commentPreference.value, ["after"])})::bigint) END,
					(${jsonRead(readAll.value, ["after"])})::bigint, 0)`,
				sql`(${event.actorType} <> 'user' or ${event.actorId} <> ${scope.userId})`,
				// A mention owns its comment's notice even after it has been read.
				notExists(
					pg
						.select({ id: workCommentMentions.commentId })
						.from(workCommentMentions)
						.where(
							and(
								eq(workCommentMentions.orgId, scope.organizationId),
								eq(workCommentMentions.userId, scope.userId),
								eq(workCommentMentions.commentId, event.id),
							),
						),
				),
			),
		)
		.orderBy(sql`${event.sequence} desc`)
		.limit(limit)
		.as("recent_task_news");
	const title = pg
		.select({ title: workItems.title })
		.from(workItems)
		.where(
			and(
				eq(workItems.id, userConfigs.key),
				eq(workItems.orgId, scope.organizationId),
			),
		);
	return await pg
		.select({
			id: recent.id,
			workItemId: userConfigs.key,
			actorId: recent.actorId,
			actorType: recent.actorType,
			eventType: recent.eventType,
			occurredAt: recent.occurredAt,
			title: sql<string>`(${title})`.as("task_title"),
		})
		.from(userConfigs)
		.leftJoin(
			read,
			and(
				eq(read.userId, scope.userId),
				eq(read.namespace, ns),
				eq(read.key, userConfigs.key),
			),
		)
		.leftJoin(
			readAll,
			and(
				eq(readAll.userId, scope.userId),
				eq(readAll.namespace, ns),
				eq(readAll.key, allTasks),
			),
		)
		.leftJoin(
			commentPreference,
			and(
				eq(commentPreference.userId, commentKey.userId),
				eq(commentPreference.namespace, commentKey.namespace),
				eq(commentPreference.key, commentKey.key),
			),
		)
		.crossJoinLateral(recent)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, taskNamespace(scope.organizationId)),
				eq(jsonRead(userConfigs.value, ["choice"]), "follow"),
				activeMember(pg, scope),
			),
		)
		.orderBy(sql`${recent.sequence} desc`)
		.limit(limit);
}

/** The reader still belongs to the organization. */
function activeMember(pg: PostgresJsDatabase, scope: Scope) {
	return exists(
		pg
			.select({ id: organizationMembers.id })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, scope.organizationId),
					eq(organizationMembers.userId, scope.userId),
					eq(organizationMembers.kind, "human"),
					eq(organizationMembers.status, "active"),
				),
			),
	);
}

/** Tasks the reader does themselves, not ones a tedi or runner does for them. */
function doneByReader(scope: Scope) {
	return and(
		eq(workItems.executorType, "human"),
		inArray(workItems.executorId, [scope.userId, "human"]),
		or(
			eq(workItems.executorId, scope.userId),
			and(
				eq(workItems.executorId, "human"),
				eq(workItems.accountableOwnerType, "user"),
				eq(workItems.accountableOwnerId, scope.userId),
			),
		),
	);
}

/**
 * Tasks the reader has to do that someone else gave them, sent back, changed or
 * ended, plus failed tedi runs on tasks they own: one notice per task. No follow choice is
 * needed; muting the task still hides it. Changes and endings count only when a
 * person made them, and an ending reaches a follower as followed-task news.
 */
export async function listUnreadTaskHandoffs(
	db: DbQueryClient,
	scope: Scope,
	limit: number,
): Promise<(TaskNewsEvent & { ownerChanged: boolean })[]> {
	const pg = db as unknown as PostgresJsDatabase;
	const event = workEvents;
	const choice = aliasedTable(userConfigs, "task_news_choice");
	const read = aliasedTable(userConfigs, "task_news_read");
	const readAll = aliasedTable(userConfigs, "all_task_news_read");
	const ns = taskReadNamespace(scope.organizationId);
	const since = new Date(Date.now() - HANDOFF_DAYS * 86_400_000).toISOString();
	// Changing the owner of a person's task gives it to someone else.
	const ownerChanged = sql<boolean>`coalesce(${event.payload}->'changedFields' @>
		'["accountableOwnerId"]'::jsonb, false)`;
	const requestChanged = sql`${event.payload}->'changedFields' ?| array[${sql.join(
		requestFields.map((field) => sql`${field}`),
		sql`, `,
	)}]::text[]`;
	const failedTediTask = and(
		eq(workItems.disposition, "accepted"),
		eq(workItems.executorType, "tedi"),
		isNull(workItems.sourceSessionKey),
		eq(workItems.accountableOwnerType, "user"),
		eq(workItems.accountableOwnerId, scope.userId),
	);
	const latest = pg
		.select({
			id: event.id,
			workItemId: event.workItemId,
			actorId: event.actorId,
			actorType: event.actorType,
			eventType: event.eventType,
			occurredAt: event.occurredAt,
			sequence: event.sequence,
			ownerChanged: ownerChanged.as("owner_changed"),
		})
		.from(event)
		.where(
			and(
				eq(event.orgId, scope.organizationId),
				eq(event.workItemId, workItems.id),
				gt(event.occurredAt, since),
				or(
					and(
						failedTediTask,
						eq(event.eventType, settledType),
						eq(event.actorType, "tedi"),
						eq(jsonRead(event.payload, ["outcome"]), "failed"),
					),
					and(
						doneByReader(scope),
						or(
							and(
								eq(workItems.disposition, "accepted"),
								or(
									inArray(event.eventType, [
										assignedType,
										acceptedType,
										sentBackType,
									]),
									and(
										eq(event.eventType, editedType),
										or(
											ownerChanged,
											and(eq(event.actorType, "user"), requestChanged),
										),
									),
								),
							),
							and(
								inArray(event.eventType, endedTypes),
								eq(event.actorType, "user"),
							),
						),
					),
				),
				or(notInArray(event.eventType, endedTypes), unreadInInbox(pg, scope)),
				sql`${event.sequence} > greatest(
					(${jsonRead(read.value, ["after"])})::bigint,
					CASE WHEN ${event.eventType} = ${settledType}
						THEN (${jsonRead(read.value, ["failuresAfter"])})::bigint END,
					(${jsonRead(readAll.value, ["after"])})::bigint, 0)`,
				sql`(${event.actorType} <> 'user' or ${event.actorId} <> ${scope.userId})`,
				// The next copy of a repeating task is told on its due day.
				sql`${event.actorId} is distinct from ${REPEATING_TASK_ACTOR.id}`,
				// An import can bring in or take back dozens of tasks at once.
				sql`${jsonRead(event.payload, ["imported"])} is distinct from 'true'`,
			),
		)
		.orderBy(sql`${event.sequence} desc`)
		.limit(1)
		.as("latest_handoff");
	const mine = (table: typeof read, namespace: string) =>
		and(eq(table.userId, scope.userId), eq(table.namespace, namespace));
	return await pg
		.select({
			id: latest.id,
			workItemId: latest.workItemId,
			actorId: latest.actorId,
			actorType: latest.actorType,
			eventType: latest.eventType,
			occurredAt: latest.occurredAt,
			title: workItems.title,
			ownerChanged: latest.ownerChanged,
		})
		.from(workItems)
		.leftJoin(
			choice,
			and(
				mine(choice, taskNamespace(scope.organizationId)),
				eq(choice.key, workItems.id),
			),
		)
		.leftJoin(read, and(mine(read, ns), eq(read.key, workItems.id)))
		.leftJoin(readAll, and(mine(readAll, ns), eq(readAll.key, allTasks)))
		.crossJoinLateral(latest)
		.where(
			and(
				eq(workItems.orgId, scope.organizationId),
				inArray(workItems.disposition, ["accepted", "completed", "cancelled"]),
				or(doneByReader(scope), failedTediTask),
				or(
					and(
						eq(workItems.disposition, "accepted"),
						isNull(workItems.handedInAt),
					),
					and(
						ne(workItems.disposition, "accepted"),
						gt(workItems.updatedAt, since),
						sql`${jsonRead(choice.value, ["choice"])} is distinct from 'follow'`,
					),
				),
				sql`${jsonRead(choice.value, ["choice"])} is distinct from 'mute'`,
				activeMember(pg, scope),
			),
		)
		.orderBy(sql`${latest.sequence} desc`)
		.limit(limit);
}

/**
 * Tasks the reader gave to somebody who then moved the dates: one row
 * for each open task, with the date before and after all unread moves.
 */
export async function listMovedTaskDates(
	db: DbQueryClient,
	scope: Scope,
	limit: number,
) {
	const pg = db as unknown as PostgresJsDatabase;
	const event = workEvents;
	const choice = aliasedTable(userConfigs, "task_news_choice");
	const read = aliasedTable(userConfigs, "task_news_read");
	const readAll = aliasedTable(userConfigs, "all_task_news_read");
	const inbox = aliasedTable(userConfigs, "task_inbox_date_read");
	const ns = taskReadNamespace(scope.organizationId);
	const since = new Date(Date.now() - HANDOFF_DAYS * 86_400_000).toISOString();
	const mine = (table: typeof read, namespace: string) =>
		and(eq(table.userId, scope.userId), eq(table.namespace, namespace));
	const newest = (column: PgColumn) =>
		sql<string>`(array_agg(${column} order by ${event.sequence} desc))[1]`;
	const move = pg
		.select({
			moveId: newest(event.id).as("move_id"),
			actorId: newest(event.actorId).as("actor_id"),
			occurredAt: newest(event.occurredAt).as("occurred_at"),
			sequence: sql<number>`max(${event.sequence})`.as("sequence"),
			moves: sql<
				TaskDatesMoved[]
			>`jsonb_agg(${event.payload}->'dates' order by ${event.sequence})`.as(
				"moves",
			),
		})
		.from(event)
		.where(
			and(
				eq(event.orgId, scope.organizationId),
				eq(event.workItemId, workItems.id),
				eq(event.eventType, editedType),
				gt(event.occurredAt, since),
				sql`${event.payload}->>'datesToldTo' = ${scope.userId}`,
				sql`${event.sequence} > greatest(
					(${jsonRead(read.value, ["after"])})::bigint,
					(${jsonRead(inbox.value, ["after"])})::bigint,
					(${jsonRead(readAll.value, ["after"])})::bigint, 0)`,
			),
		)
		.having(sql`count(*) > 0`)
		.as("unread_moves");
	const rows = await pg
		.select({
			id: move.moveId,
			workItemId: workItems.id,
			actorId: move.actorId,
			occurredAt: move.occurredAt,
			moves: move.moves,
			title: workItems.title,
		})
		.from(workItems)
		.leftJoin(
			choice,
			and(
				mine(choice, taskNamespace(scope.organizationId)),
				eq(choice.key, workItems.id),
			),
		)
		.leftJoin(read, and(mine(read, ns), eq(read.key, workItems.id)))
		.leftJoin(readAll, and(mine(readAll, ns), eq(readAll.key, allTasks)))
		.leftJoin(
			inbox,
			and(
				mine(inbox, taskInboxNamespace(scope.organizationId)),
				eq(inbox.key, sql`'dates:' || ${workItems.id}`),
			),
		)
		.crossJoinLateral(move)
		.where(
			and(
				eq(workItems.orgId, scope.organizationId),
				eq(workItems.disposition, "accepted"),
				eq(workItems.executorType, "human"),
				gt(workItems.updatedAt, since),
				sql`${jsonRead(choice.value, ["choice"])} is distinct from 'mute'`,
				activeMember(pg, scope),
			),
		)
		.orderBy(sql`${move.sequence} desc`)
		.limit(limit);
	return rows.flatMap(({ moves, ...row }) => {
		const dates: TaskDatesMoved = {};
		for (const field of ["dueDate", "startAt"] as const) {
			const changes = moves.flatMap((each) => each[field] ?? []);
			const from = changes[0]?.from ?? null;
			const to = changes.at(-1)?.to ?? null;
			if (from !== to) dates[field] = { from, to };
		}
		// Moved and moved back is no news.
		return Object.keys(dates).length ? [{ ...row, dates }] : [];
	});
}

/** A task this many days late stays in the lists; it is no longer news. */
const DUE_DAYS = 7;
const duePrefix = "due:";

/**
 * Tasks the reader does whose due day has come, one notice for each due date.
 * It follows the date: a moved task is news again on its new day. A task that
 * was given, accepted or dated on its due day or later already told the reader.
 * Reading any notice about the task on its due day or later clears this one.
 */
export async function listDueTasks(
	db: DbQueryClient,
	scope: Scope,
	today: { day: string; instant: string },
	limit: number,
) {
	const pg = db as unknown as PostgresJsDatabase;
	const event = workEvents;
	const choice = aliasedTable(userConfigs, "task_news_choice");
	const read = aliasedTable(userConfigs, "task_news_read");
	const readAll = aliasedTable(userConfigs, "all_task_news_read");
	const ns = taskReadNamespace(scope.organizationId);
	const due = sql<string>`coalesce(${workItems.dueDate}, ${workItems.deadline})`;
	const daysAgo = sql<number | null>`CASE
		WHEN ${due} ~ '^\\d{4}-\\d{2}-\\d{2}$' AND pg_input_is_valid(${due}, 'date')
			THEN ${today.day}::date - ${due}::date
		WHEN ${due} ~ '^\\d{4}-\\d{2}-\\d{2}T.*(Z|[+-]\\d{2}:\\d{2})$'
			AND pg_input_is_valid(${due}, 'timestamptz')
			THEN -floor(extract(epoch from
				(${due}::timestamptz - ${today.instant}::timestamptz)) / 86400)::int
	END`;
	const mine = (table: typeof read, namespace: string) =>
		and(eq(table.userId, scope.userId), eq(table.namespace, namespace));
	const tasks = pg
		.select({
			workItemId: workItems.id,
			title: workItems.title,
			dueDate: due.as("due_on"),
			dueAt:
				sql<string>`${today.instant}::timestamptz - (${daysAgo}) * interval '1 day'`.as(
					"due_at",
				),
			daysAgo: daysAgo.as("days_ago"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, scope.organizationId),
				eq(workItems.disposition, "accepted"),
				doneByReader(scope),
				isNull(workItems.handedInAt),
				sql`${daysAgo} between 0 and ${DUE_DAYS - 1}`,
			),
		)
		.as("due_tasks");
	const rows = await pg
		.select({
			workItemId: tasks.workItemId,
			title: tasks.title,
			dueDate: tasks.dueDate,
			daysAgo: tasks.daysAgo,
		})
		.from(tasks)
		.leftJoin(
			choice,
			and(
				mine(choice, taskNamespace(scope.organizationId)),
				eq(choice.key, tasks.workItemId),
			),
		)
		.leftJoin(read, and(mine(read, ns), eq(read.key, tasks.workItemId)))
		.leftJoin(readAll, and(mine(readAll, ns), eq(readAll.key, allTasks)))
		.where(
			and(
				sql`${jsonRead(choice.value, ["choice"])} is distinct from 'mute'`,
				sql`coalesce(greatest(${read.updatedAt}::timestamptz,
					${readAll.updatedAt}::timestamptz) < ${tasks.dueAt}, true)`,
				notExists(
					pg
						.select({ id: event.id })
						.from(event)
						.where(
							and(
								eq(event.orgId, scope.organizationId),
								eq(event.workItemId, tasks.workItemId),
								or(
									inArray(event.eventType, [
										assignedType,
										acceptedType,
										sentBackType,
									]),
									and(
										eq(event.eventType, editedType),
										sql`${event.payload}->'changedFields' ?| array['dueDate', 'deadline']`,
									),
								),
								sql`${event.occurredAt}::timestamptz >= ${tasks.dueAt}`,
								sql`${event.actorId} is distinct from ${REPEATING_TASK_ACTOR.id}`,
							),
						),
				),
				activeMember(pg, scope),
			),
		)
		.orderBy(tasks.daysAgo, tasks.workItemId)
		.limit(limit);
	return rows.map(({ daysAgo: ago, ...task }) => ({
		...task,
		id: `${duePrefix}${task.workItemId}:${task.dueDate}`,
		occurredAt: new Date(
			Date.parse(today.instant) - (ago ?? 0) * 86_400_000,
		).toISOString(),
	}));
}

export async function markTaskCommentsRead(
	db: DbQueryClient,
	scope: Scope,
	{ workItemId, commentIds }: { workItemId: string; commentIds: string[] },
) {
	const commentRuns = db
		.select({ id: workAttempts.id })
		.from(workItemComments)
		.innerJoin(
			workAttempts,
			and(
				eq(workAttempts.orgId, workItemComments.orgId),
				eq(workAttempts.workItemId, workItemComments.workItemId),
				eq(
					workAttempts.runId,
					jsonRead(workItemComments.metadata, ["childRunId"]),
				),
				eq(workAttempts.executorId, workItemComments.authorId),
				eq(workAttempts.executorType, "tedi"),
			),
		)
		.where(
			and(
				eq(workAttempts.id, workEvents.attemptId),
				eq(workItemComments.orgId, scope.organizationId),
				eq(workItemComments.workItemId, workItemId),
				eq(workItemComments.authorType, "tedi"),
				eq(
					jsonRead(workItemComments.metadata, ["source"]),
					"kernelRuntime.directDelegation",
				),
				anyIds(workItemComments.id, commentIds),
			),
		)
		.limit(1);
	const comment = and(
		eq(workEvents.eventType, "comment"),
		anyIds(workEvents.id, commentIds),
	);
	const failedRun = and(
		eq(workEvents.eventType, settledType),
		eq(jsonRead(workEvents.payload, ["outcome"]), "failed"),
		sql`(${commentRuns}) is not null`,
	);
	const [seen] = await db
		.select({
			// The settlement and its Activity comment commit separately. An
			// unrelated comment must not clear a failure that has not appeared yet.
			commentsAfter:
				sql<number>`coalesce(max(${workEvents.sequence}) filter (where ${workEvents.eventType} = 'comment'), 0)`
					.mapWith(Number)
					.as("comments_after"),
			failuresAfter:
				sql<number>`coalesce(max(${workEvents.sequence}) filter (where ${workEvents.eventType} = ${settledType}), 0)`
					.mapWith(Number)
					.as("failures_after"),
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, scope.organizationId),
				eq(workEvents.workItemId, workItemId),
				or(comment, failedRun),
			),
		);
	if (seen && (seen.commentsAfter || seen.failuresAfter))
		await saveTaskNewsRead(db, scope, workItemId, seen);
}

export async function markTaskNewsRead(
	db: DbQueryClient,
	scope: Scope,
	target?: { workItemId: string; eventId: string },
) {
	const isDue = target?.eventId.startsWith(duePrefix);
	const [latest = isDue ? { sequence: 0 } : undefined] = target
		? await db
				.select({ sequence: workEvents.sequence })
				.from(workEvents)
				.where(
					and(
						eq(workEvents.orgId, scope.organizationId),
						eq(workEvents.workItemId, target.workItemId),
						// A due date has no event: the reader has seen all there is.
						isDue ? undefined : eq(workEvents.id, target.eventId),
						inArray(workEvents.eventType, [
							...newsTypes,
							...handoffTypes,
							settledType,
						]),
					),
				)
				.orderBy(sql`${workEvents.sequence} desc`)
				.limit(1)
		: [{ sequence: await latestTaskNewsPosition(db) }];
	if (latest)
		await saveTaskNewsRead(db, scope, target?.workItemId ?? allTasks, {
			after: latest.sequence,
		});
}

/** Exact event receipts; one date notice represents all moves through its last event. */
export async function markTaskInboxUpdatesRead(
	db: DbQueryClient,
	scope: Scope,
	seen: readonly {
		id: string;
		kind:
			| "task_dates_moved"
			| "task_comment"
			| "task_completed"
			| "task_cancelled";
	}[],
) {
	if (!seen.length) return;
	const namespace = taskInboxNamespace(scope.organizationId);
	const dates = seen.filter(({ kind }) => kind === "task_dates_moved");
	const moves = dates.length
		? await db
				.select({
					workItemId: workEvents.workItemId,
					sequence: sql<number>`max(${workEvents.sequence})`
						.mapWith(Number)
						.as("sequence"),
				})
				.from(workEvents)
				.where(
					and(
						eq(workEvents.orgId, scope.organizationId),
						eq(workEvents.eventType, editedType),
						anyIds(
							workEvents.id,
							dates.map(({ id }) => id),
						),
					),
				)
				.groupBy(workEvents.workItemId)
		: [];
	const statements = [
		...seen
			.filter(({ kind }) => kind !== "task_dates_moved")
			.map(({ id }) =>
				buildUpsertUserConfigStatement(
					db,
					{ ...scope, namespace, key: id, value: {} },
					undefined,
					sql`false`,
				),
			),
		...moves.map(({ workItemId, sequence }) =>
			buildUpsertUserConfigStatement(
				db,
				{
					...scope,
					namespace,
					key: `dates:${workItemId}`,
					value: { after: sequence },
				},
				undefined,
				sql`coalesce((${jsonRead(userConfigs.value, ["after"])})::bigint, 0) < ${sequence}`,
			),
		),
	];
	if (statements.length) await db.batch(batchNonEmpty(statements));
	announceUnreadChange(scope.organizationId, { userId: scope.userId });
}

async function saveTaskNewsRead(
	db: DbQueryClient,
	scope: Scope,
	workItemId: string,
	positions:
		| { after: number }
		| { commentsAfter: number; failuresAfter: number },
) {
	const fields = Object.entries(positions).map(([key, sequence]) => ({
		key,
		sequence,
		previous: sql`coalesce((${jsonRead(userConfigs.value, [key])})::bigint, 0)`,
	}));
	const [updated] = await buildUpsertUserConfigStatement(
		db,
		{
			userId: scope.userId,
			namespace: taskReadNamespace(scope.organizationId),
			key: workItemId,
			value: positions,
		},
		// The position never moves back; the time of reading settles a due date.
		sql`${userConfigs.value} || jsonb_build_object(${sql.join(
			fields.map(
				({ key, sequence, previous }) =>
					sql`${key}::text, greatest(${previous}, ${sequence}::bigint)`,
			),
			sql`, `,
		)})`,
		"after" in positions
			? undefined
			: or(
					...fields.map(
						({ previous, sequence }) => sql`${previous} < ${sequence}`,
					),
				),
	).returning({ id: userConfigs.id });
	if (updated)
		announceUnreadChange(scope.organizationId, { userId: scope.userId });
}
