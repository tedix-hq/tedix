import {
	workspaceFileKey,
	type WorkspaceChatAttachment,
} from "@tedix/api-contract/schemas/workspace-files";
import { workspaceFileTextKey } from "@tedix/api-contract/utils/workspace-file-text";
import { workspaceChatUpload } from "./attachments";
import type { WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";

export type ConversationAddress = {
	workspaceId: string;
	conversationId: string;
};

export type ConversationMoveResult =
	| { ok: true; destination: ConversationAddress }
	| {
			ok: false;
			reason:
				| "missing"
				| "busy"
				| "different_destination"
				| "interrupted"
				| "private_memory";
	  };

export type ConversationTransfer = {
	source: ConversationAddress;
	destination: ConversationAddress;
};

export type ConversationMetadata = {
	title: string | null;
	created_at: string;
	updated_at: string;
	last_turn_at: string | null;
	archived_at: string | null;
	pinned_at?: string | null;
	without_memory?: number | null;
};

const columns = {
	turns:
		"turn_id, started_at, finished_at, status, actor_id, actor_kind, tedi_id, text, error",
	messages: "turn_id, at, message",
	events: "turn_id, at, type, body",
	chat_pins: "turn_id, part, message_id, note, pinned_by, pinned_at",
} as const;

export const conversationTransferTables = [
	"turns",
	"messages",
	"events",
	"chat_pins",
] as const;
export type ConversationTransferTable =
	(typeof conversationTransferTables)[number];
export type ConversationTransferRow = Record<string, string | number | null> & {
	row_cursor: number;
};

export function conversationTransferPage(
	storage: WorkspaceStorage,
	table: ConversationTransferTable,
	id: string,
	after: number,
): ConversationTransferRow[] {
	const size =
		table === "events"
			? "length(body)"
			: table === "messages"
				? "length(message)"
				: table === "chat_pins"
					? "length(note)"
					: "coalesce(length(text), 0)";
	const candidates = storage.exec<{ row_cursor: number; bytes: number }>(
		`SELECT rowid AS row_cursor, ${size} AS bytes FROM ${table} WHERE conversation_id = ? AND rowid > ? ORDER BY rowid LIMIT 128`,
		id,
		after,
	);
	let bytes = 0;
	let through = after;
	for (const candidate of candidates) {
		bytes += candidate.bytes;
		if (through !== after && bytes > 2_000_000) break;
		through = candidate.row_cursor;
	}
	return storage.exec<ConversationTransferRow>(
		`SELECT rowid AS row_cursor, ${columns[table]} FROM ${table} WHERE conversation_id = ? AND rowid > ? AND rowid <= ? ORDER BY rowid`,
		id,
		after,
		through,
	);
}

/** Called inside the destination's SQLite transaction with its import cursor. */
export function insertTransferredConversationRows(
	storage: WorkspaceStorage,
	table: ConversationTransferTable,
	id: string,
	rows: ConversationTransferRow[],
): void {
	const fields = columns[table].split(", ");
	const parameters = fields.map(() => "?").join(", ");
	for (const row of rows) {
		const values = fields.map((field) => row[field]);
		if (table === "events") {
			const body = JSON.parse(String(row.body));
			if ("conversationId" in body) body.conversationId = id;
			values[3] = JSON.stringify(body);
			const [event] = storage.exec<{ seq: number }>(
				"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, ?, ?, ?, ?) RETURNING seq",
				id,
				...values,
			);
			if (row.type === "turn.started")
				storage.run(
					"UPDATE turns SET first_seq = ? WHERE turn_id = ?",
					event!.seq,
					row.turn_id,
				);
			continue;
		}
		storage.run(
			`INSERT INTO ${table} (conversation_id, ${columns[table]}) VALUES (?, ${parameters})`,
			id,
			...values,
		);
	}
}

/** Chat uploads are scoped by workspace; linked workspace resources keep their own access rules. */
export async function copyConversationUploads(
	bucket: R2Bucket,
	source: WorkspaceScope,
	target: WorkspaceScope,
	rows: ConversationTransferRow[],
) {
	const ids = new Set(
		rows.flatMap(({ body }) => {
			const event = JSON.parse(String(body)) as {
				attachments?: WorkspaceChatAttachment[];
			};
			return (
				event.attachments
					?.filter((file) => file.chatOnly)
					.map((file) => file.outputId) ?? []
			);
		}),
	);
	for (const resourceId of ids) {
		const manifest = await workspaceChatUpload(bucket, source, resourceId);
		if (!manifest || (await workspaceChatUpload(bucket, target, resourceId)))
			continue;
		const sourceKey = workspaceFileKey(
			source.organizationId,
			source.workspaceId,
			resourceId,
		);
		const targetKey = workspaceFileKey(
			target.organizationId,
			target.workspaceId,
			resourceId,
		);
		const file = await bucket.get(sourceKey);
		if (!file) continue;
		const stream = new FixedLengthStream(file.size);
		await Promise.all([
			file.body.pipeTo(stream.writable),
			bucket.put(targetKey, stream.readable, {
				httpMetadata: file.httpMetadata,
			}),
		]);
		const text = await bucket.get(
			workspaceFileTextKey(
				source.organizationId,
				source.workspaceId,
				resourceId,
				true,
			),
		);
		if (text)
			await bucket.put(
				workspaceFileTextKey(
					target.organizationId,
					target.workspaceId,
					resourceId,
					true,
				),
				await text.arrayBuffer(),
			);
		await bucket.put(
			`${targetKey}.json`,
			JSON.stringify({ ...manifest, workspaceId: target.workspaceId }),
		);
	}
}
