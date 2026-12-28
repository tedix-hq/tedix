import { and, eq, gte, lt, or, sql } from "drizzle-orm";
import { containsWords } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";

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
