import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	OrganizationWorkRecordRestoreResult,
	OrganizationWorkRecordSnapshot,
	WorkRecordComment,
	WorkRecordIdentity,
	WorkRecordMismatch,
	WorkRecordParity,
	WorkRecordSource,
	WorkRecordWake,
} from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";

export const WORK_RECORD_SCHEMA = `
CREATE TABLE IF NOT EXISTS work_records (
	id TEXT PRIMARY KEY NOT NULL,
	created_at TEXT NOT NULL,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_record_comments (
	id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	removed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_comments_by_item
	ON work_record_comments (work_item_id, created_at, id);
CREATE TABLE IF NOT EXISTS work_record_wakes (
	id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	source_kind TEXT NOT NULL,
	source_id TEXT NOT NULL,
	due_at TEXT NOT NULL,
	completed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_wakes_by_item
	ON work_record_wakes (work_item_id, id);
CREATE TABLE IF NOT EXISTS work_record_restores (
	restore_id TEXT PRIMARY KEY NOT NULL,
	authorized_by TEXT NOT NULL,
	result TEXT NOT NULL
);
`;

/** A restore that would change an original ID's identity is refused whole. */
export class WorkRecordConflict extends Error {}

type RecordRow = {
	id: string;
	created_at: string;
	version: number;
	payload: string;
};
type CommentRow = {
	id: string;
	work_item_id: string;
	created_at: string;
	payload: string;
	removed_at: string | null;
};
type WakeRow = {
	id: string;
	work_item_id: string;
	source_kind: string;
	source_id: string;
	due_at: string;
	completed_at: string | null;
};

function readRecord(sql: SqlStorage, id: string) {
	return sql
		.exec<RecordRow>("SELECT * FROM work_records WHERE id = ?", id)
		.toArray()[0];
}

function readComment(sql: SqlStorage, id: string) {
	return sql
		.exec<CommentRow>("SELECT * FROM work_record_comments WHERE id = ?", id)
		.toArray()[0];
}

function readWake(sql: SqlStorage, id: string) {
	return sql
		.exec<WakeRow>("SELECT * FROM work_record_wakes WHERE id = ?", id)
		.toArray()[0];
}

function commentPayload(comment: WorkRecordComment) {
	const { id: _id, workItemId: _item, createdAt: _at, ...rest } = comment;
	return stableStringify(rest);
}

function sameIdentity(row: RecordRow, identity: WorkRecordIdentity) {
	const stored = JSON.parse(row.payload) as WorkRecordIdentity;
	return (
		stored.orgId === identity.orgId && row.created_at === identity.createdAt
	);
}

function sameWakeIdentity(row: WakeRow, wake: WorkRecordWake) {
	return (
		row.work_item_id === wake.workItemId &&
		row.source_kind === wake.sourceKind &&
		row.source_id === wake.sourceId &&
		row.due_at === wake.dueAt
	);
}

/**
 * Bring one Work Item's copy level with the shared store. Rows whose original
 * ID now names something else are left as first copied, so parity reports
 * them instead of the copy silently following. A comment gone from the shared
 * store keeps its row with a removal time; a finished wake stays finished.
 */
export function applyWorkRecordSource(
	sql: SqlStorage,
	source: WorkRecordSource,
	at: string,
) {
	const { identity } = source;
	const record = readRecord(sql, identity.id);
	if (!record || sameIdentity(record, identity))
		sql.exec(
			`INSERT INTO work_records VALUES (?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET version = excluded.version, payload = excluded.payload`,
			identity.id,
			identity.createdAt,
			identity.version,
			stableStringify(identity),
		);
	const seen = new Set<string>();
	for (const comment of source.comments) {
		seen.add(comment.id);
		const existing = readComment(sql, comment.id);
		if (
			existing &&
			(existing.work_item_id !== comment.workItemId ||
				existing.created_at !== comment.createdAt)
		)
			continue;
		sql.exec(
			`INSERT INTO work_record_comments VALUES (?, ?, ?, ?, NULL)
			ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, removed_at = NULL`,
			comment.id,
			comment.workItemId,
			comment.createdAt,
			commentPayload(comment),
		);
	}
	for (const row of sql
		.exec<{ id: string }>(
			"SELECT id FROM work_record_comments WHERE work_item_id = ? AND removed_at IS NULL",
			identity.id,
		)
		.toArray())
		if (!seen.has(row.id))
			sql.exec(
				"UPDATE work_record_comments SET removed_at = ? WHERE id = ?",
				at,
				row.id,
			);
	for (const wake of source.wakes) {
		const existing = readWake(sql, wake.id);
		if (existing && !sameWakeIdentity(existing, wake)) continue;
		sql.exec(
			`INSERT INTO work_record_wakes VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				completed_at = COALESCE(excluded.completed_at, work_record_wakes.completed_at)`,
			wake.id,
			wake.workItemId,
			wake.sourceKind,
			wake.sourceId,
			wake.dueAt,
			wake.completedAt,
		);
	}
}

/**
 * Compare one Work Item's copy with the shared store. A finished wake the
 * shared store has since pruned is history, not a mismatch.
 */
export function compareWorkRecord(
	sql: SqlStorage,
	workItemId: string,
	source: WorkRecordSource | null,
): WorkRecordParity {
	const mismatches: WorkRecordMismatch[] = [];
	const record = readRecord(sql, workItemId);
	if (!source) {
		if (record)
			mismatches.push({ kind: "identity", id: workItemId, reason: "extra" });
		return { workItemId, found: false, comments: 0, wakes: 0, mismatches };
	}
	if (!record)
		mismatches.push({ kind: "identity", id: workItemId, reason: "missing" });
	else if (record.payload !== stableStringify(source.identity))
		mismatches.push({ kind: "identity", id: workItemId, reason: "changed" });

	const comments = new Map(
		sql
			.exec<CommentRow>(
				"SELECT * FROM work_record_comments WHERE work_item_id = ? AND removed_at IS NULL",
				workItemId,
			)
			.toArray()
			.map((row) => [row.id, row]),
	);
	for (const comment of source.comments) {
		const row = comments.get(comment.id);
		comments.delete(comment.id);
		if (!row)
			mismatches.push({ kind: "comment", id: comment.id, reason: "missing" });
		else if (
			row.created_at !== comment.createdAt ||
			row.payload !== commentPayload(comment)
		)
			mismatches.push({ kind: "comment", id: comment.id, reason: "changed" });
	}
	for (const id of comments.keys())
		mismatches.push({ kind: "comment", id, reason: "extra" });

	const wakes = new Map(
		sql
			.exec<WakeRow>(
				"SELECT * FROM work_record_wakes WHERE work_item_id = ?",
				workItemId,
			)
			.toArray()
			.map((row) => [row.id, row]),
	);
	for (const wake of source.wakes) {
		const row = wakes.get(wake.id);
		wakes.delete(wake.id);
		if (!row) mismatches.push({ kind: "wake", id: wake.id, reason: "missing" });
		else if (
			!sameWakeIdentity(row, wake) ||
			(row.completed_at === null) !== (wake.completedAt === null)
		)
			mismatches.push({ kind: "wake", id: wake.id, reason: "changed" });
	}
	for (const row of wakes.values())
		if (row.completed_at === null)
			mismatches.push({ kind: "wake", id: row.id, reason: "extra" });

	return {
		workItemId,
		found: true,
		comments: source.comments.length,
		wakes: source.wakes.length,
		mismatches,
	};
}

export function exportWorkRecords(
	sql: SqlStorage,
	orgId: string,
): OrganizationWorkRecordSnapshot {
	return {
		orgId,
		records: sql
			.exec<RecordRow>("SELECT * FROM work_records ORDER BY id")
			.toArray()
			.map((row) => JSON.parse(row.payload) as WorkRecordIdentity),
		comments: sql
			.exec<CommentRow>(
				"SELECT * FROM work_record_comments ORDER BY work_item_id, created_at, id",
			)
			.toArray()
			.map((row) => ({
				...(JSON.parse(row.payload) as Omit<
					WorkRecordComment,
					"id" | "workItemId" | "createdAt"
				>),
				id: row.id,
				workItemId: row.work_item_id,
				createdAt: row.created_at,
				removedAt: row.removed_at,
			})),
		wakes: sql
			.exec<WakeRow>("SELECT * FROM work_record_wakes ORDER BY id")
			.toArray()
			.map((row) => ({
				id: row.id,
				workItemId: row.work_item_id,
				sourceKind: row.source_kind,
				sourceId: row.source_id,
				dueAt: row.due_at,
				completedAt: row.completed_at,
			})),
	};
}

/**
 * Fill what this store lacks from an exported snapshot, keeping every
 * original ID. A newer identity version replaces an older one; a removed
 * comment and a finished wake stay that way. A snapshot row that gives an
 * existing ID another organization, creation time, Work Item or wake source
 * throws `WorkRecordConflict`; the caller's transaction then keeps nothing.
 * A repeated restore id returns the first result and changes nothing.
 */
export function restoreWorkRecords(
	sql: SqlStorage,
	input: {
		orgId: string;
		restoreId: string;
		authorizedBy: string;
		snapshot: OrganizationWorkRecordSnapshot;
	},
): OrganizationWorkRecordRestoreResult {
	const prior = sql
		.exec<{ result: string }>(
			"SELECT result FROM work_record_restores WHERE restore_id = ?",
			input.restoreId,
		)
		.toArray()[0];
	if (prior)
		return {
			...(JSON.parse(prior.result) as OrganizationWorkRecordRestoreResult),
			replayed: true,
		};
	let records = 0;
	for (const identity of input.snapshot.records) {
		if (identity.orgId !== input.orgId)
			throw new WorkRecordConflict(
				`Work Item ${identity.id} belongs to another organization`,
			);
		const existing = readRecord(sql, identity.id);
		if (existing && !sameIdentity(existing, identity))
			throw new WorkRecordConflict(
				`Work Item ${identity.id} has another identity in this store`,
			);
		if (existing && existing.version >= identity.version) continue;
		sql.exec(
			`INSERT INTO work_records VALUES (?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET version = excluded.version, payload = excluded.payload`,
			identity.id,
			identity.createdAt,
			identity.version,
			stableStringify(identity),
		);
		records++;
	}
	let comments = 0;
	for (const { removedAt, ...comment } of input.snapshot.comments) {
		if (!readRecord(sql, comment.workItemId))
			throw new WorkRecordConflict(
				`Comment ${comment.id} names a Work Item the snapshot does not hold`,
			);
		const existing = readComment(sql, comment.id);
		if (!existing) {
			sql.exec(
				"INSERT INTO work_record_comments VALUES (?, ?, ?, ?, ?)",
				comment.id,
				comment.workItemId,
				comment.createdAt,
				commentPayload(comment),
				removedAt,
			);
			comments++;
			continue;
		}
		if (
			existing.work_item_id !== comment.workItemId ||
			existing.created_at !== comment.createdAt
		)
			throw new WorkRecordConflict(
				`Comment ${comment.id} belongs to another Work Item in this store`,
			);
		if (removedAt && existing.removed_at === null) {
			sql.exec(
				"UPDATE work_record_comments SET removed_at = ? WHERE id = ?",
				removedAt,
				comment.id,
			);
			comments++;
		}
	}
	let wakes = 0;
	for (const wake of input.snapshot.wakes) {
		if (!readRecord(sql, wake.workItemId))
			throw new WorkRecordConflict(
				`Wake ${wake.id} names a Work Item the snapshot does not hold`,
			);
		const existing = readWake(sql, wake.id);
		if (existing && !sameWakeIdentity(existing, wake))
			throw new WorkRecordConflict(
				`Wake ${wake.id} has another source in this store`,
			);
		if (existing && (existing.completed_at || !wake.completedAt)) continue;
		sql.exec(
			`INSERT INTO work_record_wakes VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET completed_at = excluded.completed_at`,
			wake.id,
			wake.workItemId,
			wake.sourceKind,
			wake.sourceId,
			wake.dueAt,
			wake.completedAt,
		);
		wakes++;
	}
	const result = { records, comments, wakes, replayed: false };
	sql.exec(
		"INSERT INTO work_record_restores VALUES (?, ?, ?)",
		input.restoreId,
		input.authorizedBy,
		JSON.stringify(result),
	);
	return result;
}
