import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	type WorkRecordMismatch,
	type WorkRecordParity,
	type WorkRecordSource,
	type WorkRecordSourceRef,
	visibleSource,
} from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";
import {
	readRecord,
	readComment,
	readWake,
	readRelation,
	readSourceRef,
	sameIdentity,
	sameWakeIdentity,
	sameRelationIdentity,
	sameSourceIdentity,
	commentPayload,
	sourcePayload,
	type CommentRow,
	type WakeRow,
	type RelationRow,
	type SourceRow,
} from "./organization-work-record-rows";

function liveRelations(sql: SqlStorage, workItemId: string) {
	return sql
		.exec<RelationRow>(
			`SELECT * FROM work_record_relations
			WHERE (from_work_item_id = ? OR to_work_item_id = ?) AND removed_at IS NULL`,
			workItemId,
			workItemId,
		)
		.toArray();
}

function liveSources(sql: SqlStorage, workItemId: string) {
	return sql
		.exec<SourceRow>(
			"SELECT * FROM work_record_sources WHERE work_item_id = ? AND removed_at IS NULL",
			workItemId,
		)
		.toArray();
}

const sorted = (ids: string[]) => ids.sort();

/** The Work Items that block this one, as the copy answers it. */
function copiedBlockers(rows: RelationRow[], workItemId: string) {
	return sorted(
		rows
			.filter(
				(row) =>
					row.to_work_item_id === workItemId &&
					row.relation_type === "blocks" &&
					row.blocking === 1,
			)
			.map((row) => row.from_work_item_id),
	);
}

/** Source IDs a live read shows for this Work Item, as the copy answers it. */
function copiedVisibleSources(rows: SourceRow[]) {
	return sorted(
		rows
			.filter((row) =>
				visibleSource(
					JSON.parse(row.payload) as Pick<WorkRecordSourceRef, "state">,
				),
			)
			.map((row) => row.id),
	);
}

/**
 * Bring one Work Item's copy level with the shared store. Rows whose original
 * ID now names something else are left as first copied, so parity reports
 * them instead of the copy silently following. A comment gone from the shared
 * store keeps its row with a removal time; a finished wake stays finished, and
 * an open one the shared store no longer has is finished at the sync time.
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
	const wakes = new Set<string>();
	for (const wake of source.wakes) {
		wakes.add(wake.id);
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
	// The shared store prunes only finished wakes, so an open copy of a pruned
	// one missed its completion. Left open, it would wake its owner again.
	for (const row of sql
		.exec<{ id: string }>(
			"SELECT id FROM work_record_wakes WHERE work_item_id = ? AND completed_at IS NULL",
			identity.id,
		)
		.toArray())
		if (!wakes.has(row.id))
			sql.exec(
				"UPDATE work_record_wakes SET completed_at = ? WHERE id = ?",
				at,
				row.id,
			);
	const relations = new Set<string>();
	for (const relation of source.relations) {
		relations.add(relation.id);
		const existing = readRelation(sql, relation.id);
		if (existing && !sameRelationIdentity(existing, relation)) continue;
		sql.exec(
			`INSERT INTO work_record_relations VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
			ON CONFLICT (id) DO UPDATE SET
				payload = excluded.payload,
				blocking = excluded.blocking,
				copied_at = excluded.copied_at,
				removed_at = NULL
			WHERE work_record_relations.payload IS NOT excluded.payload
				OR work_record_relations.blocking IS NOT excluded.blocking
				OR work_record_relations.removed_at IS NOT NULL`,
			relation.id,
			relation.fromWorkItemId,
			relation.toWorkItemId,
			relation.relationType,
			relation.createdAt,
			stableStringify(relation.metadata),
			relation.blocking ? 1 : 0,
			at,
		);
	}
	for (const row of liveRelations(sql, identity.id))
		if (!relations.has(row.id))
			sql.exec(
				"UPDATE work_record_relations SET removed_at = ? WHERE id = ?",
				at,
				row.id,
			);
	const sources = new Set<string>();
	for (const ref of source.sources) {
		sources.add(ref.id);
		const existing = readSourceRef(sql, ref.id);
		if (existing && !sameSourceIdentity(existing, ref)) continue;
		sql.exec(
			`INSERT INTO work_record_sources VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
			ON CONFLICT (id) DO UPDATE SET
				payload = excluded.payload,
				copied_at = excluded.copied_at,
				removed_at = NULL
			WHERE work_record_sources.payload IS NOT excluded.payload
				OR work_record_sources.removed_at IS NOT NULL`,
			ref.id,
			ref.workItemId,
			ref.provider,
			ref.externalId,
			ref.createdAt,
			sourcePayload(ref),
			at,
		);
	}
	for (const row of liveSources(sql, identity.id))
		if (!sources.has(row.id))
			sql.exec(
				"UPDATE work_record_sources SET removed_at = ? WHERE id = ?",
				at,
				row.id,
			);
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
	const relationRows = liveRelations(sql, workItemId);
	const sourceRows = liveSources(sql, workItemId);
	const blockedBy = copiedBlockers(relationRows, workItemId);
	const visibleSources = copiedVisibleSources(sourceRows);
	if (!source) {
		if (record)
			mismatches.push({ kind: "identity", id: workItemId, reason: "extra" });
		return {
			workItemId,
			found: false,
			comments: 0,
			wakes: 0,
			relations: 0,
			sources: 0,
			blockedBy,
			visibleSources,
			denied: [],
			mismatches,
		};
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

	const relations = new Map(relationRows.map((row) => [row.id, row]));
	for (const relation of source.relations) {
		const row = relations.get(relation.id);
		relations.delete(relation.id);
		if (!row)
			mismatches.push({ kind: "relation", id: relation.id, reason: "missing" });
		else if (
			!sameRelationIdentity(row, relation) ||
			row.payload !== stableStringify(relation.metadata) ||
			row.blocking !== (relation.blocking ? 1 : 0)
		)
			mismatches.push({ kind: "relation", id: relation.id, reason: "changed" });
	}
	for (const id of relations.keys())
		mismatches.push({ kind: "relation", id, reason: "extra" });

	const sources = new Map(sourceRows.map((row) => [row.id, row]));
	for (const ref of source.sources) {
		const row = sources.get(ref.id);
		sources.delete(ref.id);
		if (!row)
			mismatches.push({ kind: "source", id: ref.id, reason: "missing" });
		else if (
			!sameSourceIdentity(row, ref) ||
			row.payload !== sourcePayload(ref)
		)
			mismatches.push({ kind: "source", id: ref.id, reason: "changed" });
	}
	for (const id of sources.keys())
		mismatches.push({ kind: "source", id, reason: "extra" });

	if (blockedBy.join() !== source.blockedBy.join())
		mismatches.push({ kind: "readiness", id: workItemId, reason: "changed" });
	const visible = sorted(
		source.sources.filter(visibleSource).map((ref) => ref.id),
	);
	if (visibleSources.join() !== visible.join())
		mismatches.push({ kind: "visibility", id: workItemId, reason: "changed" });

	return {
		workItemId,
		found: true,
		comments: source.comments.length,
		wakes: source.wakes.length,
		relations: source.relations.length,
		sources: source.sources.length,
		blockedBy,
		visibleSources,
		denied: source.denied,
		mismatches,
	};
}
