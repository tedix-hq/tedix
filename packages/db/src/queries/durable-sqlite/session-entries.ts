/**
 * Reads and writes of the tedi session repo's `session_entries` log
 * (`session-entries-store/schema.ts`). Synchronous. Reads return the
 * snake_case row shape the repo's projections consume. The compacted-history
 * projection is not here: it needs `AS MATERIALIZED`, which Drizzle cannot
 * build, so packages/tedi-session runs it as one statement.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { sqliteIndexHint } from "../../utils/sqlite-index-hint";
import type { SessionEntriesDb } from "../../session-entries-store/store";
import { sessionEntries } from "../../session-entries-store/schema";

/** A message row as the recent window reads it. */
export interface SessionEntryMessageRow {
	session_key: string;
	role: string;
	content: string;
	ts: number;
	model_provider: string | null;
	model_id: string | null;
}

/** Every column of an entry. */
export interface SessionEntryFullRow extends SessionEntryMessageRow {
	id: string;
	parent_id: string | null;
	type: string;
	first_kept_entry_id: string | null;
	tokens_before: number | null;
}

const messageColumns = {
	session_key: sessionEntries.sessionKey,
	role: sessionEntries.role,
	content: sessionEntries.content,
	ts: sessionEntries.ts,
	model_provider: sessionEntries.modelProvider,
	model_id: sessionEntries.modelId,
};

/** The newest `limit` message rows across every session, ts-descending. */
export function listRecentSessionMessages(
	db: SessionEntriesDb,
	limit: number,
): SessionEntryMessageRow[] {
	return db
		.select(messageColumns)
		.from(sessionEntries)
		.where(eq(sessionEntries.type, "message"))
		.orderBy(desc(sessionEntries.ts))
		.limit(limit)
		.all();
}

/** A dangling-turn probe needs the latest message header, never its body. */
export function latestSessionMessageHeader(
	db: SessionEntriesDb,
	sessionKeys: [string] | [string, string],
) {
	return db
		.select({ role: sessionEntries.role, ts: sessionEntries.ts })
		.from(sessionEntries)
		.where(
			and(
				// bound-params: one session key and at most one legacy alias.
				inArray(sessionEntries.sessionKey, sessionKeys),
				// Exclude the global (type, ts) index: a quiet session's latest
				// message may be behind years of other conversations on that index.
				eq(sqliteIndexHint(sessionEntries.type), "message"),
			),
		)
		.orderBy(desc(sessionEntries.ts), desc(sql`rowid`))
		.limit(1)
		.get();
}

/** Whether any session has a compaction marker. */
export function hasSessionCompaction(db: SessionEntriesDb): boolean {
	return (
		db
			.select({ id: sessionEntries.id })
			.from(sessionEntries)
			.where(eq(sessionEntries.type, "compaction"))
			.limit(1)
			.get() !== undefined
	);
}

/** Branch links and cut boundaries, without transcript bodies. */
export function listSessionEntryHeaders(
	db: SessionEntriesDb,
	sessionKey: string,
) {
	return db
		.select({
			id: sessionEntries.id,
			sessionKey: sessionEntries.sessionKey,
			parentId: sessionEntries.parentId,
			type: sessionEntries.type,
			role: sessionEntries.role,
			ts: sessionEntries.ts,
			firstKeptEntryId: sessionEntries.firstKeptEntryId,
		})
		.from(sessionEntries)
		.where(eq(sessionEntries.sessionKey, sessionKey))
		.orderBy(asc(sessionEntries.ts), asc(sql`rowid`))
		.all();
}

export function readSessionEntryContent(db: SessionEntriesDb, id: string) {
	const row = db
		.select({ content: sessionEntries.content })
		.from(sessionEntries)
		.where(eq(sessionEntries.id, id))
		.get();
	if (!row) throw new Error("Session entry missing");
	return row.content;
}

/** The newest entry by ts, then id, and how many entries the session has. */
export function readSessionHead(db: SessionEntriesDb, sessionKey: string) {
	const leaf = db
		.select({ id: sessionEntries.id })
		.from(sessionEntries)
		.where(eq(sessionEntries.sessionKey, sessionKey))
		.orderBy(desc(sessionEntries.ts), desc(sessionEntries.id))
		.limit(1)
		.get();
	const count = db
		.select({ entries: sql<number>`count(*)` })
		.from(sessionEntries)
		.where(eq(sessionEntries.sessionKey, sessionKey))
		.get();
	return { leafId: leaf?.id ?? null, entries: Number(count?.entries ?? 0) };
}

/**
 * How many entries sort at or before `leafId` (by ts, then id), and how many
 * non-message entries sort after it. Undefined when the leaf is gone.
 */
export function readSessionPrefixThrough(
	db: SessionEntriesDb,
	sessionKey: string,
	leafId: string | null,
) {
	const leaf =
		leafId === null
			? undefined
			: db
					.select({ ts: sessionEntries.ts })
					.from(sessionEntries)
					.where(
						and(
							eq(sessionEntries.id, leafId),
							eq(sessionEntries.sessionKey, sessionKey),
						),
					)
					.get();
	if (leafId !== null && !leaf) return undefined;
	// With no leaf, the prefix is empty and every entry comes after it.
	const after = leaf
		? sql`(${sessionEntries.ts} > ${leaf.ts} or (${sessionEntries.ts} = ${leaf.ts} and ${sessionEntries.id} > ${leafId}))`
		: sql`1`;
	const row = db
		.select({
			entries: sql<number>`coalesce(sum(case when ${after} then 0 else 1 end), 0)`,
			laterNonMessages: sql<number>`coalesce(sum(case when ${after} and ${sessionEntries.type} <> 'message' then 1 else 0 end), 0)`,
		})
		.from(sessionEntries)
		.where(eq(sessionEntries.sessionKey, sessionKey))
		.get();
	return {
		entries: Number(row?.entries ?? 0),
		laterNonMessages: Number(row?.laterNonMessages ?? 0),
	};
}

export function latestSessionEntry(db: SessionEntriesDb, sessionKey: string) {
	return db
		.select({ id: sessionEntries.id, ts: sessionEntries.ts })
		.from(sessionEntries)
		.where(eq(sessionEntries.sessionKey, sessionKey))
		.orderBy(desc(sessionEntries.ts), desc(sql`rowid`))
		.limit(1)
		.get();
}

/** One session's entries, ts-ascending. */
export function listSessionEntries(
	db: SessionEntriesDb,
	sessionKey: string,
): SessionEntryFullRow[] {
	return db
		.select({
			id: sessionEntries.id,
			session_key: sessionEntries.sessionKey,
			parent_id: sessionEntries.parentId,
			type: sessionEntries.type,
			role: sessionEntries.role,
			content: sessionEntries.content,
			ts: sessionEntries.ts,
			first_kept_entry_id: sessionEntries.firstKeptEntryId,
			tokens_before: sessionEntries.tokensBefore,
			model_provider: sessionEntries.modelProvider,
			model_id: sessionEntries.modelId,
		})
		.from(sessionEntries)
		.where(eq(sessionEntries.sessionKey, sessionKey))
		.orderBy(asc(sessionEntries.ts))
		.all();
}

/**
 * Append an entry unless its id or its (session, idempotency key) already
 * exists; true when a row was inserted.
 */
export function appendSessionEntry(
	db: SessionEntriesDb,
	entry: typeof sessionEntries.$inferInsert,
): boolean {
	return (
		db
			.insert(sessionEntries)
			.values(entry)
			.onConflictDoNothing()
			.returning({ id: sessionEntries.id })
			.all().length > 0
	);
}

/** The message appended under this key in this session, if it landed. */
export function findSessionMessageByIdempotencyKey(
	db: SessionEntriesDb,
	p: { sessionKey: string; idempotencyKey: string },
): SessionEntryMessageRow | undefined {
	return db
		.select(messageColumns)
		.from(sessionEntries)
		.where(
			and(
				eq(sessionEntries.sessionKey, p.sessionKey),
				eq(sessionEntries.idempotencyKey, p.idempotencyKey),
			),
		)
		.limit(1)
		.get();
}
