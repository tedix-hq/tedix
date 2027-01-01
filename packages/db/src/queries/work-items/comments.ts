import { anyIds, jsonRead, jsonType, jsonWrite } from "../../core-store/pg-sql";
import {
	workEvents,
	workCommentMentions,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	publicRoutingNote,
	publicWorkMetadata,
	publicWorkText,
} from "@tedix/api-contract/utils/work-billing-notes";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import {
	readWorkUsageHold,
	routingHoldPrefix,
	type WorkUsageHold,
} from "@tedix/api-contract/utils/work-usage-hold";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	isNull,
	ne,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import type { WorkItemCommentAuthorType } from "../../schema/work-item-enums";
import { type WorkItemComment } from "../../schema/work-items";

import {
	announceCommittedWorkItemChange,
	announceUnreadChange,
} from "../../core-store/work-change";
import { ownerCommentUpdateStatements } from "./owner-updates";
import { excludeWorkItemProject } from "./project-access";

export interface AddWorkItemCommentParams {
	id: string;
	workItemId: string;
	orgId: string;
	authorType: WorkItemCommentAuthorType;
	authorId?: string;
	body: string;
	metadata?: Record<string, JsonValue>;
	createdAt: string;
	recordActivity?: boolean;
	mentionedUserIds?: string[];
	/** Explicitly send an owner update to the current run. Defaults to discussion only. */
	opensOwnerUpdate?: boolean;
}

/**
 * A comment for people, agents and chats to read. Reads that only compare or
 * resume from a comment use the stored row.
 */
function publicComment<
	T extends { body: string; metadata?: Record<string, JsonValue> | null },
>(row: T) {
	return {
		...row,
		body: publicWorkText(row.body),
		...(row.metadata && { metadata: publicWorkMetadata(row.metadata) }),
	};
}

export async function getWorkItemCommentById(
	db: DbQueryClient,
	id: string,
	scope?: { orgId: string; workItemId: string },
): Promise<WorkItemComment | null> {
	const byId = eq(workItemComments.id, id);
	const condition = scope
		? and(
				byId,
				eq(workItemComments.orgId, scope.orgId),
				eq(workItemComments.workItemId, scope.workItemId),
			)
		: byId;
	const [row] = await db
		.select()
		.from(workItemComments)
		.where(condition)
		.limit(1);
	return row ?? null;
}

export async function addWorkItemComment(
	db: DbQueryClient,
	params: AddWorkItemCommentParams,
): Promise<WorkItemComment> {
	if (containsCardSecret([params.body, params.metadata]))
		throw new Error(CARD_SECRET_MESSAGE);
	// Runners that predate the short routing note still post the whole decision.
	const routingNote = publicRoutingNote(params.body);
	if (routingNote !== null) params = { ...params, body: routingNote };
	const item = (
		await db
			.select({
				id: workItems.id,
				ownerType: workItems.accountableOwnerType,
				ownerId: workItems.accountableOwnerId,
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.id, params.workItemId),
					eq(workItems.orgId, params.orgId),
				),
			)
			.limit(1)
	)[0];
	if (!item)
		throw new Error(
			`Work Item ${params.workItemId} was not found in organization ${params.orgId}`,
		);
	const {
		recordActivity,
		opensOwnerUpdate,
		mentionedUserIds = [],
		...comment
	} = params;
	const insert = db
		.insert(workItemComments)
		.values({ ...comment, metadata: params.metadata ?? {} })
		.returning();
	const ownerUpdate =
		opensOwnerUpdate === true &&
		params.authorType === "user" &&
		item.ownerType === "user" &&
		params.authorId === item.ownerId &&
		params.metadata?.source !== "tedix-dispatcher" &&
		params.metadata?.decisionImpact !== "progress";
	if (!recordActivity && !ownerUpdate && !mentionedUserIds.length)
		return (await insert)[0]!;
	if (recordActivity && !params.authorId)
		throw new Error("Comment activity requires an authenticated author");
	// Edits update the activity summary. Only the original posted text may
	// satisfy a one-shot comment watch.
	const postedTextHash = recordActivity
		? await sha256Hex(params.body.trim())
		: undefined;
	const [rows] = await db.batch([
		insert,
		...(recordActivity
			? [
					db.insert(workEvents).values({
						id: params.id,
						orgId: params.orgId,
						workItemId: params.workItemId,
						eventType: "comment",
						actorType: params.authorType,
						actorId: params.authorId!,
						payload: {
							...params.metadata,
							summary: params.body,
							commentId: params.id,
							postedTextHash: postedTextHash!,
						},
						occurredAt: params.createdAt,
					}),
				]
			: []),
		...(ownerUpdate ? ownerCommentUpdateStatements(db, params) : []),
		...(mentionedUserIds.length
			? [
					db.insert(workCommentMentions).values(
						mentionedUserIds.map((userId) => ({
							commentId: params.id,
							orgId: params.orgId,
							userId,
							createdAt: params.createdAt,
						})),
					),
				]
			: []),
	]);
	announceCommittedWorkItemChange(params.orgId, params.workItemId);
	for (const userId of mentionedUserIds)
		announceUnreadChange(params.orgId, { userId });
	return rows[0]!;
}

/**
 * An author edits their own comment. Rewrites the body, stamps `editedAt` in
 * the metadata and keeps the matching activity entry's summary in step.
 * Returns null when no such comment by this author exists on the item.
 */
export async function editWorkItemComment(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		commentId: string;
		authorType: WorkItemCommentAuthorType;
		authorId: string;
		body: string;
		editedAt: string;
	},
): Promise<WorkItemComment | null> {
	if (containsCardSecret([params.body])) throw new Error(CARD_SECRET_MESSAGE);
	const authorComment = and(
		eq(workItemComments.id, params.commentId),
		eq(workItemComments.orgId, params.orgId),
		eq(workItemComments.workItemId, params.workItemId),
		eq(workItemComments.authorType, params.authorType),
		eq(workItemComments.authorId, params.authorId),
	);
	const [rows] = await db.batch([
		db
			.update(workItemComments)
			.set({
				body: params.body,
				metadata: jsonWrite(
					workItemComments.metadata,
					["editedAt"],
					params.editedAt,
				),
			})
			.where(authorComment)
			.returning(),
		db
			.update(workEvents)
			.set({
				payload: jsonWrite(
					jsonWrite(workEvents.payload, ["summary"], params.body),
					["editedAt"],
					params.editedAt,
				),
			})
			.where(
				and(
					eq(workEvents.id, params.commentId),
					eq(workEvents.orgId, params.orgId),
					eq(workEvents.workItemId, params.workItemId),
					eq(workEvents.eventType, "comment"),
					exists(
						db
							.select({ id: workItemComments.id })
							.from(workItemComments)
							.where(authorComment),
					),
				),
			),
	]);
	if (!rows.length) return null;
	announceCommittedWorkItemChange(params.orgId, params.workItemId);
	return rows[0]!;
}

/** An author deletes their own comment and its activity entry. */
export async function deleteWorkItemComment(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		commentId: string;
		authorType: WorkItemCommentAuthorType;
		authorId: string;
	},
): Promise<boolean> {
	const [deleted] = await db.batch([
		db
			.delete(workItemComments)
			.where(
				and(
					eq(workItemComments.id, params.commentId),
					eq(workItemComments.orgId, params.orgId),
					eq(workItemComments.workItemId, params.workItemId),
					eq(workItemComments.authorType, params.authorType),
					eq(workItemComments.authorId, params.authorId),
				),
			)
			.returning({ id: workItemComments.id }),
		db
			.delete(workEvents)
			.where(
				and(
					eq(workEvents.id, params.commentId),
					eq(workEvents.orgId, params.orgId),
					eq(workEvents.eventType, "comment"),
					eq(workEvents.actorType, params.authorType),
					eq(workEvents.actorId, params.authorId),
				),
			),
	]);
	if (deleted.length === 0) return false;
	announceCommittedWorkItemChange(params.orgId, params.workItemId);
	return true;
}

export async function addWorkItemCommentIfAbsent(
	db: DbQueryClient,
	params: AddWorkItemCommentParams,
): Promise<{ comment: WorkItemComment; inserted: boolean }> {
	const existing = await getWorkItemCommentById(db, params.id);
	if (existing) return { comment: existing, inserted: false };
	try {
		return { comment: await addWorkItemComment(db, params), inserted: true };
	} catch (error) {
		// A concurrent writer took the same id first; its primary key wins.
		const winner = await getWorkItemCommentById(db, params.id);
		if (winner) return { comment: winner, inserted: false };
		throw error;
	}
}

type WorkMentionReader = { organizationId: string; userId: string };

function unreadWorkMention(db: DbQueryClient, reader: WorkMentionReader) {
	const mention = workCommentMentions;
	return and(
		eq(mention.orgId, reader.organizationId),
		eq(mention.userId, reader.userId),
		isNull(mention.readAt),
		exists(
			db
				.select({ id: organizationMembers.id })
				.from(organizationMembers)
				.where(
					and(
						eq(organizationMembers.organizationId, mention.orgId),
						eq(organizationMembers.userId, mention.userId),
						eq(organizationMembers.kind, "human"),
						eq(organizationMembers.status, "active"),
					),
				),
		),
	);
}

export function listUnreadWorkMentions(
	db: DbQueryClient,
	reader: WorkMentionReader,
	limit: number,
) {
	const mention = workCommentMentions;
	return db
		.select({
			id: mention.commentId,
			workItemId: workItems.id,
			title: workItems.title,
			actorId: workItemComments.authorId,
			occurredAt: mention.createdAt,
		})
		.from(mention)
		.innerJoin(
			workItemComments,
			and(
				eq(workItemComments.id, mention.commentId),
				eq(workItemComments.orgId, mention.orgId),
			),
		)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workItemComments.workItemId),
				eq(workItems.orgId, mention.orgId),
			),
		)
		.where(unreadWorkMention(db, reader))
		.orderBy(desc(mention.createdAt), desc(mention.commentId))
		.limit(limit);
}

export async function markWorkMentionsRead(
	db: DbQueryClient,
	reader: WorkMentionReader,
	commentId?: string | { workItemId: string; commentIds: string[] },
) {
	const [updated] = await db
		.update(workCommentMentions)
		.set({ readAt: new Date().toISOString() })
		.where(
			and(
				unreadWorkMention(db, reader),
				typeof commentId === "string"
					? eq(workCommentMentions.commentId, commentId)
					: commentId &&
							exists(
								db
									.select({ id: workItemComments.id })
									.from(workItemComments)
									.where(
										and(
											eq(workItemComments.id, workCommentMentions.commentId),
											eq(workItemComments.orgId, reader.organizationId),
											eq(workItemComments.workItemId, commentId.workItemId),
											anyIds(workItemComments.id, commentId.commentIds),
										),
									),
							),
			),
		)
		.returning({ id: workCommentMentions.commentId });
	if (updated)
		announceUnreadChange(reader.organizationId, { userId: reader.userId });
}

export interface ListRecentWorkItemCommentsParams {
	orgId: string;
	workItemId: string;
	limit: number;
}

export async function listWorkItemCommentPage(
	db: DbQueryClient,
	params: ListRecentWorkItemCommentsParams & {
		cursor?: { at: string; id: string };
		includeCursor?: boolean;
		withTotal?: boolean;
		oldestFirst?: boolean;
	},
) {
	const comments = workItemComments;
	const scope = and(
		eq(comments.orgId, params.orgId),
		eq(comments.workItemId, params.workItemId),
	);
	const { cursor, limit, withTotal, oldestFirst } = params;
	const orderBy = oldestFirst ? asc : desc;
	const comparison = oldestFirst
		? params.includeCursor
			? sql`>=`
			: sql`>`
		: params.includeCursor
			? sql`<=`
			: sql`<`;
	const page = db
		.select()
		.from(comments)
		.where(
			and(
				scope,
				cursor
					? sql`(${comments.createdAt}, ${comments.id}) ${comparison} (${cursor.at}, ${cursor.id})`
					: undefined,
			),
		)
		.orderBy(orderBy(comments.createdAt), orderBy(comments.id))
		.limit(limit + 1);
	const [rows, totals] = withTotal
		? await db.batch([
				page,
				db.select({ total: count() }).from(comments).where(scope),
			])
		: [await page, []];
	const boundary = rows.length > limit ? rows[limit - 1] : undefined;
	const pageRows = rows.slice(0, limit).map(publicComment);
	return {
		comments: oldestFirst ? pageRows : pageRows.reverse(),
		commentCount: totals[0]?.total ?? null,
		commentsNextCursor: boundary
			? { at: boundary.createdAt, id: boundary.id }
			: null,
	};
}

/** Checklist toggles outlive the comment page that recorded them. */
export async function listWorkItemChecklistStates(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; keys: string[] },
) {
	const comments = workItemComments;
	const keyPath = ["workChecklist", "key"];
	const checkedPath = ["workChecklist", "checked"];
	const key = jsonRead(comments.metadata, keyPath);
	const checked = jsonRead(comments.metadata, checkedPath, "boolean");
	const updates = db
		.select({
			key: key.mapWith(String).as("checklist_key"),
			checked: checked.mapWith(Boolean).as("checklist_checked"),
			position: sql<number>`row_number() over (
				partition by ${key} order by ${comments.createdAt} desc, ${comments.id} desc
			)`.as("checklist_position"),
		})
		.from(comments)
		.where(
			and(
				eq(comments.orgId, params.orgId),
				eq(comments.workItemId, params.workItemId),
				eq(jsonType(comments.metadata, keyPath), "string"),
				eq(jsonType(comments.metadata, checkedPath), "boolean"),
				anyIds(key, params.keys),
			),
		)
		.as("checklist_updates");
	return db
		.select({ key: updates.key, checked: updates.checked })
		.from(updates)
		.where(eq(updates.position, 1));
}

export async function listRecentWorkItemComments(
	db: DbQueryClient,
	p: ListRecentWorkItemCommentsParams,
) {
	return db
		.select({
			id: workItemComments.id,
			authorType: workItemComments.authorType,
			authorId: workItemComments.authorId,
			body: workItemComments.body,
			createdAt: workItemComments.createdAt,
			metadata: workItemComments.metadata,
		})
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, p.orgId),
				eq(workItemComments.workItemId, p.workItemId),
			),
		)
		.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
		.limit(p.limit)
		.then((rows) => rows.map(publicComment));
}

/** Oldest comment on a Work Item whose metadata `source` matches. */
export async function getOldestWorkItemCommentBySource(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; source: string },
): Promise<WorkItemComment | undefined> {
	const [row] = await db
		.select()
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, p.orgId),
				eq(workItemComments.workItemId, p.workItemId),
				eq(jsonRead(workItemComments.metadata, ["source"]), p.source),
			),
		)
		.orderBy(asc(workItemComments.createdAt), asc(workItemComments.id))
		.limit(1);
	return row;
}

/**
 * The usage allowance a queued task waits for, from the note its runner left on
 * this revision. Null when there is no such note or its time has passed.
 */
export async function getWorkUsageHold(
	db: DbQueryClient,
	item: { orgId: string; id: string; version: number },
	now: string,
): Promise<WorkUsageHold | null> {
	const [row] = await db
		.select({ body: workItemComments.body })
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, item.orgId),
				eq(workItemComments.workItemId, item.id),
				ne(workItemComments.authorType, "imported"),
				sql`starts_with(${workItemComments.body}, ${routingHoldPrefix(item.version)})`,
			),
		)
		.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
		.limit(1);
	return row ? readWorkUsageHold(row.body, now) : null;
}

/** Newest comment by one author on a Work Item, used to skip reposting an identical notice. */
export async function getLatestWorkItemCommentByAuthor(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		authorType: WorkItemCommentAuthorType;
		authorId: string;
	},
) {
	const [row] = await db
		.select({ body: workItemComments.body })
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, p.orgId),
				eq(workItemComments.workItemId, p.workItemId),
				eq(workItemComments.authorType, p.authorType),
				eq(workItemComments.authorId, p.authorId),
			),
		)
		.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
		.limit(1);
	return row ?? null;
}

/** Identifier-only projection for the MCP comment event feed. */
export type WorkCommentEventRow = Pick<
	WorkItemComment,
	"id" | "workItemId" | "authorId" | "createdAt"
> & { authorType: WorkItemCommentAuthorType };

/** Org-scoped ascending keyset read; private content is never selected. */
export async function listWorkCommentEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		after: { at: string; id: string } | null;
		workItemId?: string;
		authorType?: WorkItemCommentAuthorType;
		excludeProjectId?: string;
		limit: number;
	},
): Promise<WorkCommentEventRow[]> {
	return db
		.select({
			id: workItemComments.id,
			workItemId: workItemComments.workItemId,
			authorType:
				sql<WorkItemCommentAuthorType>`${workItemComments.authorType}`.as(
					"author_type",
				),
			authorId: workItemComments.authorId,
			createdAt: workItemComments.createdAt,
		})
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, p.orgId),
				ne(workItemComments.authorType, "imported"),
				excludeWorkItemProject(
					db,
					workItemComments.workItemId,
					p.orgId,
					p.excludeProjectId,
				),
				p.workItemId
					? eq(workItemComments.workItemId, p.workItemId)
					: undefined,
				p.authorType
					? eq(workItemComments.authorType, p.authorType)
					: undefined,
				p.after
					? sql`(${workItemComments.createdAt}>${p.after.at} OR (${workItemComments.createdAt}=${p.after.at} AND ${workItemComments.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(asc(workItemComments.createdAt), asc(workItemComments.id))
		.limit(p.limit);
}

/** Newest comment position in the org, used to poll "from now". */
export async function getLatestWorkCommentPosition(
	db: DbQueryClient,
	orgId: string,
	excludeProjectId?: string,
): Promise<{ at: string; id: string } | null> {
	const [row] = await db
		.select({ at: workItemComments.createdAt, id: workItemComments.id })
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, orgId),
				ne(workItemComments.authorType, "imported"),
				excludeWorkItemProject(
					db,
					workItemComments.workItemId,
					orgId,
					excludeProjectId,
				),
			),
		)
		.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
		.limit(1);
	return row ?? null;
}
