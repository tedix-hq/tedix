import { and, asc, desc, eq, gte, lt, or, sql } from "drizzle-orm";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { anyIds, containsWords } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	workEvents,
	workItemComments,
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

export async function searchWorkItemContent(
	db: DbQueryClient,
	{
		orgId,
		query,
		creation,
		limit,
		excludeProjectId,
		projectIds,
		orSourceIntentPrefix,
	}: {
		orgId: string;
		query: string;
		creation?: SearchCreation;
		limit: number;
		excludeProjectId?: string;
		projectIds?: readonly string[] | null;
		/** With `projectIds`: also Work whose source intent starts with this prefix. */
		orSourceIntentPrefix?: string;
	},
) {
	const words = searchWords(query) ?? [];
	if (!words.length && (!creation || query)) return [];
	const visible = and(
		eq(workItems.orgId, orgId),
		projectIds
			? orSourceIntentPrefix
				? or(
						anyIds(workItems.projectId, projectIds),
						sql`starts_with(${workItems.sourceIntentId}, ${orSourceIntentPrefix})`,
					)
				: anyIds(workItems.projectId, projectIds)
			: undefined,
		excludeProjectId
			? sql`${workItems.projectId} IS DISTINCT FROM ${excludeProjectId}`
			: undefined,
	);
	const phrase = words.join(" <-> ");
	const matches = (
		field: typeof workItems.description | typeof workItemComments.body,
	) =>
		sql`to_tsvector('simple', regexp_replace(${field}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${phrase})`;
	const item = {
		workItemId: sql<string>`${workItems.id}`.as("work_item_id"),
		title: workItems.title,
	};
	const word = String.raw`[\p{L}\p{N}]`;
	const pattern = words.length
		? new RegExp(
				`(?<!${word})${words.join(String.raw`[^\p{L}\p{N}]+`)}(?!${word})`,
				"iu",
			)
		: undefined;
	if (creation) {
		const { maker, createdFrom, createdBefore } = creation;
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
		const rows = await db
			.select({ ...item, text: workItems.description })
			.from(workItems)
			.where(
				and(
					visible,
					maker
						? sql`(${creator}) = jsonb_build_array(${maker.kind}::text, ${maker.id}::text)`
						: undefined,
					createdFrom ? gte(workItems.createdAt, createdFrom) : undefined,
					createdBefore ? lt(workItems.createdAt, createdBefore) : undefined,
					words.length
						? or(workTextMatch(words, "any"), workItemIdFilter(idPrefix))
						: undefined,
				),
			)
			.orderBy(desc(workItems.createdAt), workItems.id)
			.limit(limit);
		return rows.flatMap(({ text, ...hit }) => {
			const snippet = pattern ? workSnippet(text, pattern) : undefined;
			if (
				words.length &&
				!snippet &&
				!words.every((term) =>
					hit.title.toLowerCase().includes(term.toLowerCase()),
				) &&
				!(idPrefix && hit.workItemId.startsWith(idPrefix))
			)
				return [];
			return [{ ...hit, commentId: null, snippet: snippet ?? "" }];
		});
	}
	const [descriptions, comments] = await db.batch([
		db
			.select({
				...item,
				text: workItems.description,
				commentId: sql<null>`null`,
			})
			.from(workItems)
			.where(and(visible, matches(workItems.description)))
			.orderBy(desc(workItems.updatedAt), workItems.id)
			.limit(limit),
		db
			.select({
				...item,
				text: workItemComments.body,
				commentId: workItemComments.id,
			})
			.from(workItemComments)
			.innerJoin(workItems, eq(workItems.id, workItemComments.workItemId))
			.where(
				and(
					visible,
					eq(workItemComments.orgId, orgId),
					matches(workItemComments.body),
				),
			)
			.orderBy(desc(workItemComments.createdAt), workItemComments.id)
			.limit(limit),
	]);
	// Apply note visibility to the complete text before matching or cutting it:
	// the label that withholds a figure may be on a different line.
	return [...descriptions, ...comments].flatMap(({ text, ...hit }) => {
		const snippet = pattern && workSnippet(text, pattern);
		return snippet ? [{ ...hit, snippet }] : [];
	});
}

function workSnippet(text: string | null, pattern: RegExp) {
	const shown = publicWorkText(withoutQuotedAnswers(text ?? ""));
	const match = pattern.exec(shown);
	if (!match) return;
	const start = Math.max(0, match.index - 30);
	const found = match.index + match[0].length;
	// Cut between words, so a result never starts or ends inside one.
	let before = shown.slice(start, match.index);
	if (start > 0) before = before.replace(/^\S*\s+/, "… ");
	let after = shown.slice(found, found + 70);
	if (found + 70 < shown.length) after = after.replace(/\s+\S*$/, " …");
	return (before + match[0] + after).trim();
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
