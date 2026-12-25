import type {
	OrganizationWorkRecordSnapshot,
	WorkRecordComment,
	WorkRecordIdentity,
	WorkRecordRelation,
	WorkRecordSourceRef,
} from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";
import type {
	RecordRow,
	CommentRow,
	WakeRow,
	RelationRow,
	SourceRow,
} from "./organization-work-record-rows";

/** Every copied row in this store, in a stable order. */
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
