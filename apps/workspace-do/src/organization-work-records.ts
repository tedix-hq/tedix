import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	OrganizationWorkRecordRestoreResult,
	OrganizationWorkRecordSnapshot,
	WorkRecordComment,
	WorkRecordIdentity,
	WorkRecordLinkOwners,
	WorkRecordRelation,
	WorkRecordSourceRef,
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
	type RecordRow,
	type CommentRow,
	type WakeRow,
	type RelationRow,
	type SourceRow,
} from "./organization-work-record-rows";

/** A restore that would change an original ID's identity is refused whole. */
export class WorkRecordConflict extends Error {}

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
