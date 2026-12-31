import { announceUnreadChange } from "../core-store/work-change";
import { organizationMembers } from "../schema-pg/tables/access";
import {
	outputCommentNotices,
	outputComments,
	workspaceOutputIndex,
} from "../schema-pg/tables/workspaces";
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	not,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../query-client";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";

export type OutputCommentRow = typeof outputComments.$inferSelect;
export type NewOutputCommentRow = typeof outputComments.$inferInsert;
type OutputScope = { organizationId: string; outputId: string };
type Actor = {
	authorType: NonNullable<OutputCommentRow["resolvedByType"]>;
	authorId: string;
};

const inOutput = (scope: OutputScope) =>
	and(
		eq(outputComments.organizationId, scope.organizationId),
		eq(outputComments.outputId, scope.outputId),
	);

// These rows carry Inbox notices, not messages in the comment panel.
const isSuggestionNote = sql<boolean>`(${outputComments.anchor} is null and ${outputComments.threadId} = ${outputComments.id})`;
const isResolutionNote = sql<boolean>`(${outputComments.anchor} is null and ${outputComments.resolvedAt} is not null)`;
const decisionKind = sql`split_part(${outputComments.body}, ':', 1)`;
const suggestionDecision = sql<
	"accepted" | "refused" | null
>`case when ${isSuggestionNote} and ${decisionKind} in ('accepted', 'refused') then ${decisionKind} end`;

/** Every comment of one file, oldest first. */
export function listOutputComments(db: DbQueryClient, scope: OutputScope) {
	return db
		.select()
		.from(outputComments)
		.where(and(inOutput(scope), not(isSuggestionNote), not(isResolutionNote)))
		.orderBy(asc(outputComments.createdAt), asc(outputComments.id))
		.limit(10_000);
}

/** The comments of one thread, its first one first; empty when it is gone. */
export function listOutputCommentThread(
	db: DbQueryClient,
	scope: OutputScope & { threadId: string },
) {
	return db
		.select()
		.from(outputComments)
		.where(
			and(
				inOutput(scope),
				eq(outputComments.threadId, scope.threadId),
				not(isResolutionNote),
			),
		)
		.orderBy(asc(outputComments.createdAt), asc(outputComments.id));
}

export async function countOutputCommentThreads(
	db: DbQueryClient,
	scope: OutputScope,
): Promise<number> {
	const [row] = await db
		.select({ total: count() })
		.from(outputComments)
		.where(and(inOutput(scope), isNotNull(outputComments.anchor)));
	return row?.total ?? 0;
}

export async function addOutputComment(
	db: DbQueryClient,
	comment: typeof outputComments.$inferInsert,
	notices: { userId: string; mentioned: boolean }[],
): Promise<void> {
	await db.batch([
		db.insert(outputComments).values(comment),
		...(notices.length
			? [
					db.insert(outputCommentNotices).values(
						notices.map((notice) => ({
							...notice,
							commentId: comment.id,
							organizationId: comment.organizationId,
							createdAt: comment.createdAt,
						})),
					),
				]
			: []),
	]);
	for (const { userId } of notices)
		announceUnreadChange(comment.organizationId, { userId });
}

/** Tells `userId` that someone suggested changes, unless they still have to look. */
export async function noteOutputSuggestions(
	db: DbQueryClient,
	scope: OutputScope,
	from: { authorType: "user"; authorId: string },
	userId: string,
): Promise<void> {
	const [waiting] = await db
		.select({ id: outputComments.id })
		.from(outputComments)
		.innerJoin(
			outputCommentNotices,
			eq(outputCommentNotices.commentId, outputComments.id),
		)
		.where(
			and(
				inOutput(scope),
				isSuggestionNote,
				sql`${suggestionDecision} is null`,
				eq(outputComments.authorId, from.authorId),
				eq(outputCommentNotices.userId, userId),
				isNull(outputCommentNotices.readAt),
			),
		)
		.limit(1);
	if (waiting) return;
	const id = crypto.randomUUID();
	await addOutputComment(
		db,
		{
			...scope,
			...from,
			id,
			threadId: id,
			body: "Suggested changes",
			createdAt: new Date().toISOString(),
			anchor: null,
		},
		[{ userId, mentioned: false }],
	);
}

/** One unread decision per person and file until they open it. */
export async function noteOutputSuggestionDecision(
	db: DbQueryClient,
	scope: OutputScope,
	from: Actor,
	userId: string,
	decision: "accepted" | "refused",
	place: { revision: number; index: number },
): Promise<void> {
	const id = crypto.randomUUID();
	const at = new Date().toISOString();
	const lockKey = JSON.stringify([
		"output-suggestion-decision",
		scope.organizationId,
		scope.outputId,
		userId,
	]);
	const [, added] = await db.batch([
		db.run(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`),
		db.all<{ user_id: string }>(sql`
			with note as (
				insert into ${outputComments}
					(id, organization_id, output_id, thread_id, author_type, author_id,
					 body, created_at, anchor_revision)
				select ${id}, ${scope.organizationId}, ${scope.outputId}, ${id},
					${from.authorType}, ${from.authorId}, ${`${decision}:${place.index}`},
					${at}, ${place.revision}
				where not exists (
					select 1 from ${outputComments}
					join ${outputCommentNotices}
						on ${outputCommentNotices.commentId} = ${outputComments.id}
					where ${inOutput(scope)} and ${suggestionDecision} is not null
						and ${outputCommentNotices.userId} = ${userId}
						and ${outputCommentNotices.readAt} is null
				)
				returning id
			)
			insert into ${outputCommentNotices}
				(comment_id, organization_id, user_id, mentioned, created_at)
			select note.id, ${scope.organizationId}, ${userId}, false, ${at} from note
			returning user_id
		`),
	]);
	if (added.length) announceUnreadChange(scope.organizationId, { userId });
}

/** First-revision imports are recorded together, without creating any notices. */
export async function addImportedOutputComments(
	db: DbQueryClient,
	comments: NewOutputCommentRow[],
): Promise<void> {
	if (!comments.length) return;
	// A review with replies can contain thousands of rows. Keep one atomic
	// insert batch while staying below Postgres's per-statement parameter limit.
	await db.batch(
		batchNonEmpty(
			chunkForBoundParams(comments, 500).map((rows) =>
				// A keyed create sent again brings the same ids.
				db.insert(outputComments).values(rows).onConflictDoNothing(),
			),
		),
	);
}

/** Resolves or reopens a thread; false when it is gone. */
export async function resolveOutputComment(
	db: DbQueryClient,
	scope: OutputScope & { threadId: string },
	resolved: (Actor & { at: string }) | null,
	readerId?: string,
): Promise<boolean> {
	const root = and(
		inOutput(scope),
		eq(outputComments.id, scope.threadId),
		isNotNull(outputComments.anchor),
	);
	if (resolved) {
		const id = crypto.randomUUID();
		const rows = await db.all<{ user_id: string | null }>(sql`
			with changed as (
				update ${outputComments}
				set resolved_at = ${resolved.at}, resolved_by_type = ${resolved.authorType},
					resolved_by_id = ${resolved.authorId}
				where ${root} and ${outputComments.resolvedAt} is null
				returning id
			), participants as (
				select distinct ${outputComments.authorId} as user_id
				from ${outputComments}
				join ${organizationMembers} on
					${organizationMembers.organizationId} = ${scope.organizationId}
					and ${organizationMembers.userId} = ${outputComments.authorId}
					and ${organizationMembers.kind} = 'human'
					and ${organizationMembers.status} = 'active'
				where ${inOutput(scope)} and ${outputComments.threadId} = ${scope.threadId}
					and ${outputComments.authorType} = 'user' and not ${isResolutionNote}
					and ${outputComments.authorId} is distinct from ${readerId ?? null}
					and (${resolved.authorType} <> 'user' or ${outputComments.authorId} <> ${resolved.authorId})
			), note as (
				insert into ${outputComments}
					(id, organization_id, output_id, thread_id, author_type, author_id,
					 body, created_at, resolved_at)
				select ${id}, ${scope.organizationId}, ${scope.outputId}, changed.id,
					${resolved.authorType}, ${resolved.authorId}, 'Thread resolved',
					${resolved.at}, ${resolved.at}
				from changed where exists (select 1 from participants)
				returning id
			), notices as (
				insert into ${outputCommentNotices}
					(comment_id, organization_id, user_id, mentioned, created_at)
				select note.id, ${scope.organizationId}, participants.user_id, false, ${resolved.at}
				from note cross join participants
				returning user_id
			)
			select notices.user_id from changed left join notices on true
		`);
		for (const { user_id } of rows)
			if (user_id)
				announceUnreadChange(scope.organizationId, { userId: user_id });
		return rows.length > 0;
	}
	const rows = await db
		.update(outputComments)
		.set({
			resolvedAt: null,
			resolvedByType: null,
			resolvedById: null,
		})
		.where(root)
		.returning({ id: outputComments.id });
	return rows.length > 0;
}

/** Deletes one comment, or a whole thread by its first comment. */
export async function deleteOutputComment(
	db: DbQueryClient,
	scope: OutputScope & { commentId: string; thread: boolean },
): Promise<void> {
	await db
		.delete(outputComments)
		.where(
			and(
				inOutput(scope),
				eq(
					scope.thread ? outputComments.threadId : outputComments.id,
					scope.commentId,
				),
			),
		);
}

export function deleteOutputCommentsStatement(
	db: DbQueryClient,
	scope: OutputScope,
) {
	return db.delete(outputComments).where(inOutput(scope));
}

/** The passages of a file's comments that were last matched before `revision`. */
export function listOutputCommentAnchors(
	db: DbQueryClient,
	scope: OutputScope & { revision: number },
) {
	return db
		.select({
			id: outputComments.id,
			anchor: outputComments.anchor,
			present: outputComments.present,
			anchorRevision: outputComments.anchorRevision,
		})
		.from(outputComments)
		.where(
			and(
				inOutput(scope),
				isNotNull(outputComments.anchor),
				lt(outputComments.anchorRevision, scope.revision),
			),
		);
}

/** Records where passages are in `revision`. A newer match is never undone. */
export async function moveOutputCommentAnchors(
	db: DbQueryClient,
	scope: OutputScope & { revision: number },
	moved: Pick<OutputCommentRow, "id" | "anchor" | "present">[],
): Promise<void> {
	const statements = moved.map(({ id, anchor, present }) =>
		db
			.update(outputComments)
			.set({ anchor, present, anchorRevision: scope.revision })
			.where(
				and(
					inOutput(scope),
					eq(outputComments.id, id),
					lt(outputComments.anchorRevision, scope.revision),
				),
			),
	);
	const [first, ...rest] = statements;
	if (first) await db.batch([first, ...rest]);
}

/** The comment a person opened; its whole thread is then read. */
const opened = alias(outputComments, "opened_comment");

type Reader = { organizationId: string; userId: string };

function unreadNotice(db: DbQueryClient, reader: Reader) {
	const notice = outputCommentNotices;
	return and(
		eq(notice.organizationId, reader.organizationId),
		eq(notice.userId, reader.userId),
		isNull(notice.readAt),
		exists(
			db
				.select({ id: organizationMembers.id })
				.from(organizationMembers)
				.where(
					and(
						eq(organizationMembers.organizationId, notice.organizationId),
						eq(organizationMembers.userId, notice.userId),
						eq(organizationMembers.kind, "human"),
						eq(organizationMembers.status, "active"),
					),
				),
		),
	);
}

/** The caller still checks which of these workspaces the reader may open. */
export function listUnreadOutputCommentNotices(
	db: DbQueryClient,
	reader: Reader,
	limit: number,
) {
	const notice = outputCommentNotices;
	return db
		.select({
			id: notice.commentId,
			mentioned: notice.mentioned,
			suggestion: isSuggestionNote.as("is_suggestion"),
			decision: suggestionDecision.as("suggestion_decision"),
			decisionIndex: sql<string>`split_part(${outputComments.body}, ':', 2)`.as(
				"decision_index",
			),
			anchorRevision: outputComments.anchorRevision,
			resolution: isResolutionNote.as("is_resolution"),
			threadId: outputComments.threadId,
			occurredAt: notice.createdAt,
			outputId: outputComments.outputId,
			actorType: outputComments.authorType,
			actorId: outputComments.authorId,
			title: workspaceOutputIndex.title,
			workspaceId: workspaceOutputIndex.workspaceId,
		})
		.from(notice)
		.innerJoin(outputComments, eq(outputComments.id, notice.commentId))
		.innerJoin(
			workspaceOutputIndex,
			and(
				eq(workspaceOutputIndex.organizationId, notice.organizationId),
				eq(workspaceOutputIndex.outputId, outputComments.outputId),
				eq(workspaceOutputIndex.isCurrent, 1),
				ne(workspaceOutputIndex.status, "archived"),
			),
		)
		.where(unreadNotice(db, reader))
		.orderBy(desc(notice.createdAt), desc(notice.commentId))
		.limit(limit);
}

/** The notices of suggested changes in one file this person has not looked at. */
export async function unreadSuggestionNotices(
	db: DbQueryClient,
	reader: Reader,
	outputId: string,
): Promise<string[]> {
	const rows = await db
		.select({ id: outputCommentNotices.commentId })
		.from(outputCommentNotices)
		.innerJoin(
			outputComments,
			eq(outputComments.id, outputCommentNotices.commentId),
		)
		.where(
			and(
				unreadNotice(db, reader),
				eq(outputComments.outputId, outputId),
				isSuggestionNote,
			),
		)
		.limit(50);
	return rows.map(({ id }) => id);
}

export async function markOutputCommentNoticesRead(
	db: DbQueryClient,
	reader: Reader,
	which?: { commentIds: string[] } | { threadOf: string },
): Promise<void> {
	if (which && "commentIds" in which && !which.commentIds.length) return;
	const [updated] = await db
		.update(outputCommentNotices)
		.set({ readAt: new Date().toISOString() })
		.where(
			and(
				unreadNotice(db, reader),
				which === undefined
					? undefined
					: "commentIds" in which
						? // bound-params: one unread list, at most 50 comments.
							inArray(outputCommentNotices.commentId, which.commentIds)
						: exists(
								db
									.select({ id: outputComments.id })
									.from(outputComments)
									.innerJoin(
										opened,
										and(
											eq(opened.organizationId, reader.organizationId),
											eq(opened.id, which.threadOf),
											eq(opened.threadId, outputComments.threadId),
										),
									)
									.where(eq(outputComments.id, outputCommentNotices.commentId)),
							),
			),
		)
		.returning({ id: outputCommentNotices.commentId });
	if (updated)
		announceUnreadChange(reader.organizationId, { userId: reader.userId });
}
