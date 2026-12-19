import { sql } from "drizzle-orm";
import {
	anyIds,
	containsText,
	coreStore,
	jsonRead,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type {
	KernelRuntimeEvent,
	kernelRuntimeEvents,
} from "../../schema/runtime-event-ledgers";

const D1_IN_LIST_CHUNK = 50;

export type KernelMessageSearch = { conversationIds: string[]; query: string };

export function assertMessageSearchBatch(search: KernelMessageSearch): void {
	if (search.conversationIds.length > D1_IN_LIST_CHUNK)
		throw new Error("Search up to 50 conversations per batch");
}

export function messageSearchConditions(
	db: DbQueryClient,
	table: typeof kernelRuntimeEvents,
	search: KernelMessageSearch,
) {
	const text = sql`coalesce(${table.delta}, ${jsonRead(db, table.payload, ["content"])}, ${jsonRead(db, table.payload, ["text"])}, ${jsonRead(db, table.payload, ["message", "content"])}, '')`;
	// Match SQLite's ASCII-only lower() behavior on Postgres.
	const folded =
		coreStore(db) === "postgres"
			? sql`translate(${text}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`
			: sql`lower(${text})`;
	return [
		// bound-params: the caller checks the conversation batch with assertMessageSearchBatch.
		anyIds(db, table.conversationId, search.conversationIds),
		containsText(
			db,
			folded,
			search.query.replace(/[A-Z]/g, (char) => char.toLowerCase()),
		),
	];
}

export function buildArchivedMessageMatcher(search: KernelMessageSearch) {
	const needle = search.query.toLowerCase();
	return (row: KernelRuntimeEvent): boolean => {
		if (
			!row.conversationId ||
			!search.conversationIds.includes(row.conversationId)
		)
			return false;
		const payload = row.payload;
		const message = payload?.message;
		const messageContent =
			message && typeof message === "object" && !Array.isArray(message)
				? message.content
				: undefined;
		const text = String(
			row.delta ?? payload?.content ?? payload?.text ?? messageContent ?? "",
		).toLowerCase();
		return !needle || text.includes(needle);
	};
}
