import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	type OrganizationWorkRecordRestoreResult,
	type OrganizationWorkRecordSnapshot,
	type WorkRecordComment,
	type WorkRecordIdentity,
	type WorkRecordLinkOwners,
	type WorkRecordMismatch,
	type WorkRecordParity,
	type WorkRecordRelation,
	type WorkRecordSource,
	type WorkRecordSourceRef,
	type WorkRecordWake,
	visibleSource,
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
CREATE TABLE IF NOT EXISTS work_record_relations (
	id TEXT PRIMARY KEY NOT NULL,
	from_work_item_id TEXT NOT NULL,
	to_work_item_id TEXT NOT NULL,
	relation_type TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	blocking INTEGER NOT NULL,
	copied_at TEXT NOT NULL,
	removed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_relations_from
	ON work_record_relations (from_work_item_id, id);
CREATE INDEX IF NOT EXISTS work_record_relations_to
	ON work_record_relations (to_work_item_id, id);
CREATE TABLE IF NOT EXISTS work_record_sources (
	id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	provider TEXT NOT NULL,
	external_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	copied_at TEXT NOT NULL,
	removed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_sources_by_item
	ON work_record_sources (work_item_id, id);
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

type RelationRow = {
	id: string;
	from_work_item_id: string;
	to_work_item_id: string;
	relation_type: string;
	created_at: string;
	payload: string;
	blocking: number;
	copied_at: string;
	removed_at: string | null;
};
type SourceRow = {
	id: string;
	work_item_id: string;
	provider: string;
	external_id: string;
	created_at: string;
	payload: string;
	copied_at: string;
	removed_at: string | null;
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

function readRelation(sql: SqlStorage, id: string) {
	return sql
		.exec<RelationRow>("SELECT * FROM work_record_relations WHERE id = ?", id)
		.toArray()[0];
}

function readSourceRef(sql: SqlStorage, id: string) {
	return sql
		.exec<SourceRow>("SELECT * FROM work_record_sources WHERE id = ?", id)
		.toArray()[0];
}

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

function sameRelationIdentity(row: RelationRow, relation: WorkRecordRelation) {
	return (
		row.from_work_item_id === relation.fromWorkItemId &&
		row.to_work_item_id === relation.toWorkItemId &&
		row.relation_type === relation.relationType &&
		row.created_at === relation.createdAt
	);
}

function sameSourceIdentity(row: SourceRow, source: WorkRecordSourceRef) {
	return (
		row.work_item_id === source.workItemId &&
		row.provider === source.provider &&
		row.external_id === source.externalId &&
		row.created_at === source.createdAt
	);
}

function sourcePayload(source: WorkRecordSourceRef) {
	const {
		id: _id,
		workItemId: _item,
		provider: _provider,
		externalId: _external,
		createdAt: _at,
		...rest
	} = source;
	return stableStringify(rest);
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
		relations: sql
			.exec<RelationRow>("SELECT * FROM work_record_relations ORDER BY id")
			.toArray()
			.map((row) => ({
				id: row.id,
				fromWorkItemId: row.from_work_item_id,
				toWorkItemId: row.to_work_item_id,
				relationType: row.relation_type,
				metadata: JSON.parse(row.payload) as WorkRecordRelation["metadata"],
				createdAt: row.created_at,
				blocking: row.blocking === 1,
				copiedAt: row.copied_at,
				removedAt: row.removed_at,
			})),
		sources: sql
			.exec<SourceRow>(
				"SELECT * FROM work_record_sources ORDER BY work_item_id, id",
			)
			.toArray()
			.map((row) => ({
				...(JSON.parse(row.payload) as Omit<
					WorkRecordSourceRef,
					"id" | "workItemId" | "provider" | "externalId" | "createdAt"
				>),
				id: row.id,
				workItemId: row.work_item_id,
				provider: row.provider,
				externalId: row.external_id,
				createdAt: row.created_at,
				copiedAt: row.copied_at,
				removedAt: row.removed_at,
			})),
	};
}

/**
 * The Work Items and projects that a snapshot's live relations and sources
 * link to; a restore asks the shared store who owns each of them.
 */
export function snapshotLinks(snapshot: OrganizationWorkRecordSnapshot) {
	const workItemIds = new Set<string>();
	const projectIds = new Set<string>();
	for (const relation of snapshot.relations)
		if (!relation.removedAt) {
			workItemIds.add(relation.fromWorkItemId);
			workItemIds.add(relation.toWorkItemId);
		}
	for (const source of snapshot.sources)
		if (!source.removedAt) {
			workItemIds.add(source.workItemId);
			if (source.projectId) projectIds.add(source.projectId);
		}
	return { workItemIds: [...workItemIds], projectIds: [...projectIds] };
}

/**
 * Fill what this store lacks from an exported snapshot, keeping every
 * original ID. A newer identity version replaces an older one; a removed
 * comment and a finished wake stay that way. A snapshot row that gives an
 * existing ID another organization, creation time, Work Item or wake source
 * throws `WorkRecordConflict`; the caller's transaction then keeps nothing.
 * So does a live relation or source that links a Work Item or project the
 * shared store (`owners`) does not place in this organization. A newer copy
 * of a relation or source replaces an older one; a removed one stays removed.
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
	owners: WorkRecordLinkOwners,
): OrganizationWorkRecordRestoreResult {
	const prior = sql
		.exec<{ result: string }>(
			"SELECT result FROM work_record_restores WHERE restore_id = ?",
			input.restoreId,
		)
		.toArray()[0];
	if (prior)
		// Results stored before relations and sources were copied lack them.
		return {
			relations: 0,
			sources: 0,
			...(JSON.parse(
				prior.result,
			) as Partial<OrganizationWorkRecordRestoreResult>),
			replayed: true,
		} as OrganizationWorkRecordRestoreResult;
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
	const inOrganization = (workItemId: string) =>
		owners.workItems[workItemId] === input.orgId;
	let relations = 0;
	for (const { removedAt, copiedAt, ...relation } of input.snapshot.relations) {
		if (
			!removedAt &&
			!(
				inOrganization(relation.fromWorkItemId) &&
				inOrganization(relation.toWorkItemId)
			)
		)
			throw new WorkRecordConflict(
				`Relation ${relation.id} links a Work Item outside this organization`,
			);
		if (
			!readRecord(sql, relation.fromWorkItemId) &&
			!readRecord(sql, relation.toWorkItemId)
		)
			throw new WorkRecordConflict(
				`Relation ${relation.id} names no Work Item the snapshot holds`,
			);
		const existing = readRelation(sql, relation.id);
		if (existing && !sameRelationIdentity(existing, relation))
			throw new WorkRecordConflict(
				`Relation ${relation.id} links other Work Items in this store`,
			);
		if (
			existing?.removed_at ||
			(existing && existing.copied_at >= copiedAt && !removedAt)
		)
			continue;
		if (existing && removedAt) {
			sql.exec(
				"UPDATE work_record_relations SET removed_at = ? WHERE id = ?",
				removedAt,
				relation.id,
			);
			relations++;
			continue;
		}
		sql.exec(
			`INSERT INTO work_record_relations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				payload = excluded.payload,
				blocking = excluded.blocking,
				copied_at = excluded.copied_at`,
			relation.id,
			relation.fromWorkItemId,
			relation.toWorkItemId,
			relation.relationType,
			relation.createdAt,
			stableStringify(relation.metadata),
			relation.blocking ? 1 : 0,
			copiedAt,
			removedAt,
		);
		relations++;
	}
	let sources = 0;
	for (const { removedAt, copiedAt, ...ref } of input.snapshot.sources) {
		if (!removedAt && !inOrganization(ref.workItemId))
			throw new WorkRecordConflict(
				`Source ${ref.id} links a Work Item outside this organization`,
			);
		if (
			!removedAt &&
			ref.projectId &&
			owners.projects[ref.projectId] !== input.orgId
		)
			throw new WorkRecordConflict(
				`Source ${ref.id} links a project outside this organization`,
			);
		if (!readRecord(sql, ref.workItemId))
			throw new WorkRecordConflict(
				`Source ${ref.id} names a Work Item the snapshot does not hold`,
			);
		const existing = readSourceRef(sql, ref.id);
		if (existing && !sameSourceIdentity(existing, ref))
			throw new WorkRecordConflict(
				`Source ${ref.id} belongs to another Work Item in this store`,
			);
		if (
			existing?.removed_at ||
			(existing && existing.copied_at >= copiedAt && !removedAt)
		)
			continue;
		if (existing && removedAt) {
			sql.exec(
				"UPDATE work_record_sources SET removed_at = ? WHERE id = ?",
				removedAt,
				ref.id,
			);
			sources++;
			continue;
		}
		sql.exec(
			`INSERT INTO work_record_sources VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				payload = excluded.payload,
				copied_at = excluded.copied_at`,
			ref.id,
			ref.workItemId,
			ref.provider,
			ref.externalId,
			ref.createdAt,
			sourcePayload(ref),
			copiedAt,
			removedAt,
		);
		sources++;
	}
	const result = {
		records,
		comments,
		wakes,
		relations,
		sources,
		replayed: false,
	};
	sql.exec(
		"INSERT INTO work_record_restores VALUES (?, ?, ?)",
		input.restoreId,
		input.authorizedBy,
		JSON.stringify(result),
	);
	return result;
}
