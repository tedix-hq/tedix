import {
	aliasedTable,
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { jsonRead } from "../core-store/pg-sql";
import { announceUnreadChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import { userConfigs } from "../schema-pg/tables/organizations";
import {
	workCommentMentions,
	workEvents,
	workItems,
} from "../schema-pg/tables/work";
import {
	buildUpsertUserConfigStatement,
	getUserConfig,
	listUserConfigsByKeys,
} from "./user-configs";
import type { WorkspaceUnreadScope } from "./workspace-unread";

type Scope = WorkspaceUnreadScope;
type Choice = "default" | "follow" | "mute";
type Resource =
	| { type: "task"; id: string }
	| { type: "file"; id: string; workspaceId: string };
const taskNamespace = (org: string) => `os.task-news:${org}`;
const fileNamespace = (org: string) => `os.file-news:${org}`;
const taskReadNamespace = (org: string) => `os.task-news-read:${org}`;
const allTasks = "all";
const newsTypes = ["comment", "work.completed", "work.cancelled"];
const assignedType = "work.assigned";
const sentBackType = "work.hand_in_sent_back";
const editedType = "work.specification_updated";
const handoffTypes = [assignedType, sentBackType, editedType];
/** A task given to someone long ago stays under Your tasks; it is no longer news. */
const HANDOFF_DAYS = 14;

function preferenceKey(scope: Scope, resource: Resource) {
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
	resource: Resource,
) {
	return preference(
		(await getUserConfig(db, preferenceKey(scope, resource)))?.value,
	).choice;
}

export async function setResourceNewsChoice(
	db: DbQueryClient,
	scope: Scope,
	resource: Resource,
	choice: Choice,
	after: number,
) {
	await buildUpsertUserConfigStatement(
		db,
		{
			...preferenceKey(scope, resource),
			value: {
				choice,
				after,
				...(resource.type === "file" && { workspaceId: resource.workspaceId }),
			},
		},
		sql`excluded.value`,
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

export async function listUnreadTaskNews(
	db: DbQueryClient,
	scope: Scope,
	limit: number,
): Promise<TaskNewsEvent[]> {
	const pg = db as unknown as PostgresJsDatabase;
	const event = workEvents;
	const read = aliasedTable(userConfigs, "task_news_read");
	const readAll = aliasedTable(userConfigs, "all_task_news_read");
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
				sql`${event.sequence} > greatest(
					(${jsonRead(userConfigs.value, ["after"])})::bigint,
					(${jsonRead(read.value, ["after"])})::bigint,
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
		.crossJoinLateral(recent)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, taskNamespace(scope.organizationId)),
				eq(jsonRead(userConfigs.value, ["choice"]), "follow"),
				exists(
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
				),
			),
		)
		.orderBy(sql`${recent.sequence} desc`)
		.limit(limit);
}

/**
 * Open tasks the reader has to do that someone else gave them or sent back,
 * newest first: at most one notice for each task, gone once it is handed in.
 * No follow choice is needed; muting the task still hides it.
 */
export async function listUnreadTaskHandoffs(
	db: DbQueryClient,
	scope: Scope,
	limit: number,
): Promise<(TaskNewsEvent & { sentBack: boolean })[]> {
	const pg = db as unknown as PostgresJsDatabase;
	const event = workEvents;
	const choice = aliasedTable(userConfigs, "task_news_choice");
	const read = aliasedTable(userConfigs, "task_news_read");
	const readAll = aliasedTable(userConfigs, "all_task_news_read");
	const ns = taskReadNamespace(scope.organizationId);
	const since = new Date(Date.now() - HANDOFF_DAYS * 86_400_000).toISOString();
	const latest = pg
		.select({
			id: event.id,
			workItemId: event.workItemId,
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
				eq(event.workItemId, workItems.id),
				gt(event.occurredAt, since),
				// Changing the owner of a person's task gives it to someone else.
				sql`(${event.eventType} in (${assignedType}, ${sentBackType}) or
					(${event.eventType} = ${editedType} and
					${event.payload}->'changedFields' @> '["accountableOwnerId"]'::jsonb))`,
				sql`${event.sequence} > greatest(
					(${jsonRead(read.value, ["after"])})::bigint,
					(${jsonRead(readAll.value, ["after"])})::bigint, 0)`,
				sql`(${event.actorType} <> 'user' or ${event.actorId} <> ${scope.userId})`,
			),
		)
		.orderBy(sql`${event.sequence} desc`)
		.limit(1)
		.as("latest_handoff");
	const mine = (table: typeof read, namespace: string) =>
		and(eq(table.userId, scope.userId), eq(table.namespace, namespace));
	const rows = await pg
		.select({
			id: latest.id,
			workItemId: latest.workItemId,
			actorId: latest.actorId,
			actorType: latest.actorType,
			eventType: latest.eventType,
			occurredAt: latest.occurredAt,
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
		.crossJoinLateral(latest)
		.where(
			and(
				eq(workItems.orgId, scope.organizationId),
				eq(workItems.disposition, "accepted"),
				eq(workItems.executorType, "human"),
				isNull(workItems.handedInAt),
				or(
					eq(workItems.executorId, scope.userId),
					and(
						eq(workItems.executorId, "human"),
						eq(workItems.accountableOwnerType, "user"),
						eq(workItems.accountableOwnerId, scope.userId),
					),
				),
				sql`${jsonRead(choice.value, ["choice"])} is distinct from 'mute'`,
				exists(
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
				),
			),
		)
		.orderBy(sql`${latest.sequence} desc`)
		.limit(limit);
	return rows.map((row) => ({
		...row,
		sentBack: row.eventType === sentBackType,
	}));
}

export async function markTaskNewsRead(
	db: DbQueryClient,
	scope: Scope,
	target?: { workItemId: string; eventId: string },
) {
	const [latest] = target
		? await db
				.select({ sequence: workEvents.sequence })
				.from(workEvents)
				.where(
					and(
						eq(workEvents.orgId, scope.organizationId),
						eq(workEvents.workItemId, target.workItemId),
						eq(workEvents.id, target.eventId),
						inArray(workEvents.eventType, [...newsTypes, ...handoffTypes]),
					),
				)
		: [{ sequence: await latestTaskNewsPosition(db) }];
	if (!latest) return;
	await buildUpsertUserConfigStatement(
		db,
		{
			userId: scope.userId,
			namespace: taskReadNamespace(scope.organizationId),
			key: target?.workItemId ?? allTasks,
			value: { after: latest.sequence },
		},
		sql`excluded.value`,
		sql`(${jsonRead(userConfigs.value, ["after"])})::bigint < ${latest.sequence}`,
	);
	announceUnreadChange(scope.organizationId, { userId: scope.userId });
}
