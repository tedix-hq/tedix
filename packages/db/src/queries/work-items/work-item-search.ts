import {
	and,
	asc,
	desc,
	eq,
	gte,
	lt,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import type { SearchWorkCompletion } from "@tedix/api-contract/schemas/work-item-list-input";
import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import {
	hasWords,
	searchRecovery,
	searchRecoveryPattern,
} from "@tedix/api-contract/utils/search-words";
import { anyIds, containsWords } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	osWorkspaceChildVisibleToPredicate,
	type OsWorkspaceViewer,
} from "../os-workspaces/workspaces";
import {
	workEvents,
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";

export function workItemIdStartsWith(prefix: string) {
	const id = sql`${workItems.id} COLLATE "C"`;
	// This range requires byte ordering. A locale can sort ':' before '9'.
	const last = prefix.charCodeAt(prefix.length - 1);
	const end = prefix.slice(0, -1) + String.fromCharCode(last + 1);
	return and(gte(id, prefix), lt(id, end));
}

const FULL_UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A full id uses the primary key; a shorter id uses an index-backed range. */
export function workItemIdFilter(prefix: string | undefined) {
	const idPrefix = prefix?.trim().toLowerCase();
	if (!idPrefix) return undefined;
	return FULL_UUID_PATTERN.test(idPrefix)
		? eq(workItems.id, idPrefix)
		: workItemIdStartsWith(idPrefix);
}

/** Every typed word occurs in the title, in any order. */
export function titleWordsFilter(titleContains: string | undefined) {
	// Match the trigram index expression.
	return and(
		...containsWords(
			sql`translate(${workItems.title}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`,
			titleContains ?? "",
		),
	);
}

const searchWords = (query: string) => query.match(/[\p{L}\p{N}]+/gu);

export function workSearchWorkspaceVisibility(
	db: DbQueryClient,
	orgId: string,
	viewer: OsWorkspaceViewer | undefined,
) {
	if (!viewer) return undefined;
	return osWorkspaceChildVisibleToPredicate(
		db,
		orgId,
		workItems.workspaceId,
		viewer,
	);
}

/** The given Work Items this viewer may see by their workspace. */
export async function listVisibleWorkItemIds(
	db: DbQueryClient,
	{
		orgId,
		ids,
		viewer,
	}: { orgId: string; ids: string[]; viewer: OsWorkspaceViewer | undefined },
): Promise<string[]> {
	if (!ids.length) return [];
	const rows = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				anyIds(workItems.id, ids),
				workSearchWorkspaceVisibility(db, orgId, viewer),
			),
		);
	return rows.map((row) => row.id);
}

export async function searchWorkItemContent(
	db: DbQueryClient,
	{
		orgId,
		query,
		creation,
		completion,
		limit,
		excludeProjectId,
		projectIds,
		orWorkspaceId,
		workspaceViewer,
	}: {
		orgId: string;
		query: string;
		creation?: SearchCreation;
		completion?: SearchWorkCompletion;
		limit: number;
		excludeProjectId?: string;
		projectIds?: readonly string[] | null;
		/** With `projectIds`: also tasks filed directly in this workspace. */
		orWorkspaceId?: string;
		workspaceViewer?: OsWorkspaceViewer;
	},
) {
	const words = searchWords(query) ?? [];
	if (!words.length && (query || (!creation && !completion))) return [];
	const visible = and(
		eq(workItems.orgId, orgId),
		projectIds
			? orWorkspaceId
				? or(
						anyIds(workItems.projectId, projectIds),
						eq(workItems.workspaceId, orWorkspaceId),
					)
				: anyIds(workItems.projectId, projectIds)
			: undefined,
		excludeProjectId
			? sql`${workItems.projectId} IS DISTINCT FROM ${excludeProjectId}`
			: undefined,
		workSearchWorkspaceVisibility(db, orgId, workspaceViewer),
	);
	const matchingTask = completion
		? and(
				visible,
				eq(workItems.disposition, "completed"),
				completion.completedFrom
					? gte(workItems.completedAt, completion.completedFrom)
					: undefined,
				completion.completedBefore
					? lt(workItems.completedAt, completion.completedBefore)
					: undefined,
			)
		: visible;
	const phrase = words.join(" <-> ");
	const matches = (
		field: typeof workItems.description | typeof workItemComments.body,
	) =>
		sql`to_tsvector('simple', regexp_replace(${field}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${phrase})`;
	const item = {
		workItemId: sql<string>`${workItems.id}`.as("work_item_id"),
		title: workItems.title,
		disposition: workItems.disposition,
		completedAt: workItems.completedAt,
	};
	const word = String.raw`[\p{L}\p{N}]`;
	const pattern = words.length
		? new RegExp(
				`(?<!${word})${words.join(String.raw`[^\p{L}\p{N}]+`)}(?!${word})`,
				"iu",
			)
		: undefined;
	const recoverySource = searchRecoveryPattern(searchRecovery(words.join(" ")));
	const recovery = recoverySource
		? new RegExp(`(?<!${word})(?:${recoverySource})(?!${word})`, "iu")
		: undefined;
	const recovered = (field: SQLWrapper) =>
		recoverySource
			? sql`coalesce(${field} ~* ${`\\m(?:${recoverySource})\\M`}, false)`
			: sql`false`;
	const exactTitle = words.length ? workTextMatch(words, "title") : undefined;
	const searchComments = () => {
		const commentMatch = matches(workItemComments.body);
		return db
			.select({
				...item,
				text: workItemComments.body,
				commentId: workItemComments.id,
				at: workItemComments.createdAt,
			})
			.from(workItemComments)
			.innerJoin(workItems, eq(workItems.id, workItemComments.workItemId))
			.where(
				and(
					matchingTask,
					eq(workItemComments.orgId, orgId),
					or(commentMatch, recovered(workItemComments.body)),
				),
			)
			.orderBy(
				sql`case when ${commentMatch} then 0 else 1 end`,
				desc(workItemComments.createdAt),
				workItemComments.id,
			)
			.limit(limit);
	};
	if (creation || completion) {
		const { maker, createdFrom, createdBefore } = creation ?? {};
		// The creation receipt records the creator independently of the current
		// owner. An accepted child may begin with a work.accepted receipt.
		const creator = db
			.select({
				actor: sql`jsonb_build_array(${workEvents.actorType}, ${workEvents.actorId})`,
			})
			.from(workEvents)
			.where(
				and(
					eq(workEvents.orgId, orgId),
					eq(workEvents.workItemId, workItems.id),
					or(
						eq(workEvents.eventType, "work.created"),
						and(
							eq(workEvents.eventType, "work.accepted"),
							sql`${workEvents.payload}->>'parentAttemptId' is not null`,
						),
					),
				),
			)
			.orderBy(asc(workEvents.sequence))
			.limit(1);
		const idPrefix = /^[0-9a-f-]{6,36}$/.test(query) ? query : undefined;
		const tasks = db
			.select({
				...item,
				text: workItems.description,
				at: workItems.createdAt,
			})
			.from(workItems)
			.where(
				and(
					matchingTask,
					maker
						? sql`(${creator}) = jsonb_build_array(${maker.kind}::text, ${maker.id}::text)`
						: undefined,
					createdFrom ? gte(workItems.createdAt, createdFrom) : undefined,
					createdBefore ? lt(workItems.createdAt, createdBefore) : undefined,
					words.length
						? or(
								workTextMatch(words, "any"),
								workItemIdFilter(idPrefix),
								recovered(workItems.title),
								recovered(workItems.description),
							)
						: undefined,
				),
			)
			.orderBy(
				...(words.length
					? [sql`case when ${workTextMatch(words, "any")} then 0 else 1 end`]
					: []),
				desc(completion ? workItems.completedAt : workItems.createdAt),
				workItems.id,
			)
			.limit(limit);
		const [rows, comments] =
			!creation && words.length
				? await db.batch([tasks, searchComments()])
				: [await tasks, []];
		const hits = rows.flatMap(({ text, ...hit }) => {
			const snippet = workSnippet(text, pattern, recovery)?.snippet;
			if (
				words.length &&
				!snippet &&
				!hasWords(hit.title, words.join(" ")) &&
				!recovery?.test(hit.title) &&
				!(idPrefix && hit.workItemId.startsWith(idPrefix))
			)
				return [];
			return [{ ...hit, commentId: null, snippet: snippet ?? "" }];
		});
		const commentHits = comments.flatMap(({ text, ...hit }) => {
			const passage = workSnippet(text, pattern, recovery);
			return passage ? [{ ...hit, snippet: passage.snippet }] : [];
		});
		return withReplacement(db, orgId, visible, [...hits, ...commentHits]);
	}
	const descriptionMatch = matches(workItems.description);
	const [descriptions, comments] = await db.batch([
		db
			.select({
				...item,
				text: workItems.description,
				commentId: sql<null>`null`,
				at: workItems.createdAt,
			})
			.from(workItems)
			.where(
				and(
					visible,
					or(
						descriptionMatch,
						recovered(workItems.description),
						recovered(workItems.title),
					),
				),
			)
			.orderBy(
				sql`case when ${descriptionMatch} or ${exactTitle} then 0 else 1 end`,
				desc(workItems.updatedAt),
				workItems.id,
			)
			.limit(limit),
		searchComments(),
	]);
	// Apply note visibility to the complete text before matching or cutting it:
	// the label that withholds a figure may be on a different line.
	const hits = [...descriptions, ...comments]
		.flatMap(({ text, ...hit }) => {
			const passage = workSnippet(text, pattern, recovery);
			if (passage) return [{ ...hit, ...passage }];
			return !hit.commentId && recovery?.test(hit.title)
				? [{ ...hit, snippet: "", exact: hasWords(hit.title, words.join(" ")) }]
				: [];
		})
		.sort((left, right) => Number(right.exact) - Number(left.exact))
		.map(({ exact: _, ...hit }) => hit);
	return withReplacement(db, orgId, visible, hits);
}

/**
 * Names the visible task that a match's task was recorded as replaced by.
 * Only an explicit "supersedes" link counts; a later task or comment on the
 * same subject does not.
 */
async function withReplacement<Hit extends { workItemId: string }>(
	db: DbQueryClient,
	orgId: string,
	visible: ReturnType<typeof and>,
	hits: Hit[],
) {
	const ids = [...new Set(hits.map((hit) => hit.workItemId))];
	const links = ids.length
		? await db
				.select({
					replacedId: workItemRelations.toWorkItemId,
					newerId: workItems.id,
					newerTitle: workItems.title,
					recordedAt: workItemRelations.createdAt,
				})
				.from(workItemRelations)
				.innerJoin(
					workItems,
					eq(workItems.id, workItemRelations.fromWorkItemId),
				)
				.where(
					and(
						visible,
						eq(workItemRelations.orgId, orgId),
						eq(workItemRelations.relationType, "supersedes"),
						anyIds(workItemRelations.toWorkItemId, ids),
					),
				)
				.orderBy(desc(workItemRelations.createdAt), workItems.id)
		: [];
	const replacedBy = new Map<
		string,
		{ workItemId: string; title: string; at: string }
	>();
	for (const link of links)
		if (!replacedBy.has(link.replacedId))
			replacedBy.set(link.replacedId, {
				workItemId: link.newerId,
				title: link.newerTitle,
				at: link.recordedAt,
			});
	return hits.map((hit) => ({
		...hit,
		replacedBy: replacedBy.get(hit.workItemId) ?? null,
	}));
}

function workSnippet(
	text: string | null,
	pattern: RegExp | undefined,
	recovery: RegExp | undefined,
) {
	const shown = publicWorkText(withoutQuotedAnswers(text ?? ""));
	const literal = pattern?.exec(shown);
	const match = literal ?? recovery?.exec(shown);
	if (!match) return;
	const start = Math.max(0, match.index - 30);
	const found = match.index + match[0].length;
	// Cut between words, so a result never starts or ends inside one.
	let before = shown.slice(start, match.index);
	if (start > 0) before = before.replace(/^\S*\s+/, "… ");
	let after = shown.slice(found, found + 70);
	if (found + 70 < shown.length) after = after.replace(/\s+\S*$/, " …");
	return {
		snippet: (before + match[0] + after).trim(),
		exact: Boolean(literal),
	};
}

// A title matches every query word in any order. A long description holds
// most common words, so it matches only the query as a phrase.
function workTextMatch(words: string[], fields: "title" | "any") {
	// Match the expressions in the Postgres text search indexes.
	const title = sql`to_tsvector('simple', regexp_replace(${workItems.title}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${words.join(" & ")})`;
	if (fields === "title") return title;
	return or(
		title,
		sql`to_tsvector('simple', regexp_replace(${workItems.description}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${words.join(" <-> ")})`,
	);
}

export function workTextFilter(query: string | undefined) {
	if (query === undefined) return undefined;
	const words = searchWords(query);
	if (!words) return sql`false`;
	return workTextMatch(words, "any");
}

/** Title matches sort ahead of description-only matches. */
export function workTitleRank(query: string | undefined) {
	const words = query === undefined ? null : searchWords(query);
	if (!words) return [];
	return [sql`CASE WHEN ${workTextMatch(words, "title")} THEN 0 ELSE 1 END`];
}
