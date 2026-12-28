import { sql } from "drizzle-orm";
import { anyIds, containsText, jsonRead } from "../../core-store/pg-sql";
import type { KernelRuntimeEvent } from "../../schema/runtime-event-ledgers";
import { kernelRuntimeEvents } from "../../schema-pg/tables/kernel";

const SEARCH_BATCH_SIZE = 50;

export type KernelMessageSearch = { conversationIds: string[]; query: string };

export function assertMessageSearchBatch(search: KernelMessageSearch): void {
	if (search.conversationIds.length > SEARCH_BATCH_SIZE)
		throw new Error("Search up to 50 conversations per batch");
}

export function messageSearchConditions(search: KernelMessageSearch) {
	const { delta, payload, conversationId } = kernelRuntimeEvents;
	const text = sql`coalesce(${delta}, ${jsonRead(payload, ["content"])}, ${jsonRead(payload, ["text"])}, ${jsonRead(payload, ["message", "content"])}, '')`;
	// Fold ASCII only, as the archive matcher's partitions do.
	const folded = sql`translate(${text}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`;
	return [
		// bound-params: the caller checks the conversation batch with assertMessageSearchBatch.
		anyIds(conversationId, search.conversationIds),
		containsText(
			folded,
			search.query.replace(/[A-Z]/g, (char) => char.toLowerCase()),
		),
	];
}

/** `json_extract` in a logs partition: text as it is, a structure as JSON. */
function jsonText(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** The logs partitions fold ASCII only. */
const foldAscii = (text: string) =>
	text.replace(/[A-Z]/g, (char) => char.toLowerCase());

export function buildArchivedMessageMatcher(search: KernelMessageSearch) {
	const needle = foldAscii(search.query);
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
		const text =
			row.delta ??
			jsonText(payload?.content) ??
			jsonText(payload?.text) ??
			jsonText(messageContent) ??
			"";
		return foldAscii(text).includes(needle);
	};
}
