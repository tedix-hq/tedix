/**
 * Counts rows of a workspace that name a billing read, and takes the answers
 * they quote out of its chats, whoever wrote them there. The original rows stay
 * in `withheld_records`, which nothing serves.
 */
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import {
	type BillingReadPosition,
	type BillingReadSlice,
	countBillingReads,
	countInParts,
	KEY_VALUE,
} from "@tedix/api-contract/utils/billing-read-counts";
import {
	type QuotingRow,
	withholdQuotingRows,
} from "@tedix/api-contract/utils/withhold-quoting-rows";
import { workspacePiFacet } from "./workspace-pi-alarm";
import { piCheckpointChunks, wholeRecords } from "./workspace-pi-checkpoint";

/** A store as the count and the clean-up read it. */
const countedStorage = (storage: DurableObjectStorage) => ({
	sql: storage.sql,
	kv: wholeRecords(storage),
	transactionSync: <T>(change: () => T) => storage.transactionSync(change),
});

/** What to keep of a row. A saved turn can be too large for one record. */
function originals(
	storage: DurableObjectStorage,
	table: string,
	key: string,
	row: QuotingRow,
): Array<[key: string, record: QuotingRow]> {
	const chunks = table === KEY_VALUE ? piCheckpointChunks(storage, key) : [];
	return chunks.length
		? chunks.map(([chunk, value]) => [chunk, { value }])
		: [[key, row]];
}

/** Their arguments were approved as they are, under a hash of that text. */
const APPROVED = "approvals";

function withhold(
	storage: DurableObjectStorage,
	table: string,
	keys: string[],
): number {
	if (table === APPROVED) return 0;
	const now = new Date().toISOString();
	const text = (value: unknown) => (typeof value === "string" ? value : null);
	const chatOf = (key: string, row: QuotingRow) => {
		if (table === KEY_VALUE) return key.match(/^compaction:(.+)$/)?.[1];
		return text(table === "conversations" ? row.id : row.conversation_id);
	};
	return withholdQuotingRows(
		countedStorage(storage),
		table,
		keys,
		(key, row) => {
			for (const [kept, record] of originals(storage, table, key, row))
				storage.sql.exec(
					"INSERT INTO withheld_records (conversation_id, turn_id, source, source_key, record, withheld_at) VALUES (?, ?, ?, ?, ?, ?)",
					// Deleting a chat deletes its originals too.
					chatOf(key, row) ?? "",
					text(row.turn_id),
					// Not a name that a store upgrade puts back by.
					`quoted:${table}`,
					kept,
					JSON.stringify(record),
					now,
				);
		},
	);
}

/** The same in the object of one chat, which is deleted with the chat. */
export function countChatBillingReads(
	storage: DurableObjectStorage,
	from?: BillingReadPosition,
): BillingReadSlice {
	const counted = countedStorage(storage);
	return countBillingReads(counted, from, (table, keys) =>
		withholdQuotingRows(counted, table, keys, (key, row) => {
			storage.sql.exec(`CREATE TABLE IF NOT EXISTS withheld_records (
				source TEXT NOT NULL,
				source_key TEXT NOT NULL,
				record TEXT NOT NULL,
				withheld_at TEXT NOT NULL,
				PRIMARY KEY (source, source_key)
			)`);
			for (const [kept, record] of originals(storage, table, key, row))
				storage.sql.exec(
					"INSERT OR IGNORE INTO withheld_records (source, source_key, record, withheld_at) VALUES (?, ?, ?, ?)",
					table,
					kept,
					JSON.stringify(record),
					new Date().toISOString(),
				);
		}),
	);
}

/**
 * Chats with a turn that named a billing read. Each chat's own object keeps the
 * progress of its last turns, so only these can hold such an answer.
 */
function chatsNamingReads(storage: DurableObjectStorage): string[] {
	const sources = [
		["events", "body"],
		["messages", "message"],
		["binding_calls", "result"],
		["withheld_records", "record"],
	] as const;
	const named = (column: string) =>
		BILLING_FIGURE_TOOLS.map(() => `instr(${column}, ?) > 0`).join(" OR ");
	return [
		...new Set(
			sources.flatMap(([table, column]) =>
				storage.sql
					.exec<{ id: string }>(
						`SELECT DISTINCT conversation_id AS id FROM ${table}
						 WHERE conversation_id IN (SELECT id FROM conversations) AND (${named(column)})`,
						...BILLING_FIGURE_TOOLS,
					)
					.toArray()
					.map(({ id }) => id),
			),
		),
	];
}

export function countWorkspaceBillingReads(
	ctx: DurableObjectState,
	from?: BillingReadPosition,
): Promise<BillingReadSlice> {
	const { storage } = ctx;
	return countInParts(
		[
			{
				id: "",
				name: "workspace",
				read: (at) =>
					countBillingReads(countedStorage(storage), at, (table, keys) =>
						withhold(storage, table, keys),
					),
			},
			...chatsNamingReads(storage).map((id) => ({
				id,
				name: "chat progress",
				read: (at?: BillingReadPosition) =>
					workspacePiFacet(ctx, id).billingReadCounts(at),
			})),
		],
		from,
	);
}
