import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { and, eq, gte, lt, or, sql } from "drizzle-orm";
import {
	byteOrderedText,
	containsText,
	coreStore,
} from "../../core-store/dialect";
import { workItems } from "../../schema/work-items";

export function workItemIdStartsWith(db: DbQueryClient, prefix: string) {
	const id = byteOrderedText(db, coreTable(db, workItems).id);
	// This range requires byte ordering. A locale can sort ':' before '9'.
	const last = prefix.charCodeAt(prefix.length - 1);
	const end = prefix.slice(0, -1) + String.fromCharCode(last + 1);
	return and(gte(id, prefix), lt(id, end));
}

const FULL_UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A full id uses the primary key; a shorter id uses an index-backed range. */
export function workItemIdFilter(
	db: DbQueryClient,
	prefix: string | undefined,
) {
	const idPrefix = prefix?.trim().toLowerCase();
	if (!idPrefix) return undefined;
	return FULL_UUID_PATTERN.test(idPrefix)
		? eq(coreTable(db, workItems).id, idPrefix)
		: workItemIdStartsWith(db, idPrefix);
}

export function titleSubstringFilter(
	db: DbQueryClient,
	titleContains: string | undefined,
) {
	const items = coreTable(db, workItems);
	if (!titleContains) return undefined;
	// MATCH phrases escape quotes, not LIKE wildcards, and have no D1 LIKE
	// length cap. Trigrams cannot find strings shorter than three code points.
	const indexed =
		[...titleContains].length >= 3 && !titleContains.includes("\0");
	return and(
		indexed && coreStore(db) === "d1"
			? sql`${items}.rowid IN (SELECT rowid FROM work_item_title_search WHERE work_item_title_search MATCH ${`"${titleContains.replaceAll('"', '""')}"`})`
			: undefined,
		// Keep SQLite's existing lower/instr semantics, including literal % and _.
		coreStore(db) === "d1"
			? containsText(db, sql`lower(${items.title})`, titleContains)
			: sql`translate(${items.title}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE ${`%${titleContains.replace(/[\\%_]/g, "\\$&")}%`} ESCAPE '\\'`,
	);
}

const searchWords = (query: string) => query.match(/[\p{L}\p{N}]+/gu);

// A title matches every query word in any order. A long description holds
// most common words, so it matches only the query as a phrase.
function workTextMatch(
	db: DbQueryClient,
	words: string[],
	fields: "title" | "any",
) {
	const items = coreTable(db, workItems);
	if (coreStore(db) === "d1") {
		const terms = words.map((word) => `"${word}"`).join(" AND ");
		const match =
			fields === "title"
				? `title : (${terms})`
				: `title : (${terms}) OR description : "${words.join(" ")}"`;
		return sql`${items}.rowid IN (
			SELECT rowid FROM work_item_text_search
			WHERE work_item_text_search MATCH ${match}
		)`;
	}
	// Match the expressions in the Postgres text search indexes.
	const title = sql`to_tsvector('simple', regexp_replace(${items.title}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${words.join(" & ")})`;
	if (fields === "title") return title;
	return or(
		title,
		sql`to_tsvector('simple', regexp_replace(${items.description}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${words.join(" <-> ")})`,
	);
}

export function workTextFilter(db: DbQueryClient, query: string | undefined) {
	if (query === undefined) return undefined;
	const words = searchWords(query);
	if (!words) return sql`false`;
	return workTextMatch(db, words, "any");
}

/** Title matches sort ahead of description-only matches. */
export function workTitleRank(db: DbQueryClient, query: string | undefined) {
	const words = query === undefined ? null : searchWords(query);
	if (!words) return [];
	return [
		sql`CASE WHEN ${workTextMatch(db, words, "title")} THEN 0 ELSE 1 END`,
	];
}
