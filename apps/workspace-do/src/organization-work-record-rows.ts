import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	type WorkRecordComment,
	type WorkRecordIdentity,
	type WorkRecordRelation,
	type WorkRecordSourceRef,
	type WorkRecordWake,
} from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";

export type RecordRow = {
	id: string;
	created_at: string;
	version: number;
	payload: string;
};
export type CommentRow = {
	id: string;
	work_item_id: string;
	created_at: string;
	payload: string;
	removed_at: string | null;
};
export type WakeRow = {
	id: string;
	work_item_id: string;
	source_kind: string;
	source_id: string;
	due_at: string;
	completed_at: string | null;
};

export type RelationRow = {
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
export type SourceRow = {
	id: string;
	work_item_id: string;
	provider: string;
	external_id: string;
	created_at: string;
	payload: string;
	copied_at: string;
	removed_at: string | null;
};

export function readRecord(sql: SqlStorage, id: string) {
	return sql
		.exec<RecordRow>("SELECT * FROM work_records WHERE id = ?", id)
		.toArray()[0];
}

export function readComment(sql: SqlStorage, id: string) {
	return sql
		.exec<CommentRow>("SELECT * FROM work_record_comments WHERE id = ?", id)
		.toArray()[0];
}

export function readWake(sql: SqlStorage, id: string) {
	return sql
		.exec<WakeRow>("SELECT * FROM work_record_wakes WHERE id = ?", id)
		.toArray()[0];
}

export function readRelation(sql: SqlStorage, id: string) {
	return sql
		.exec<RelationRow>("SELECT * FROM work_record_relations WHERE id = ?", id)
		.toArray()[0];
}

export function readSourceRef(sql: SqlStorage, id: string) {
	return sql
		.exec<SourceRow>("SELECT * FROM work_record_sources WHERE id = ?", id)
		.toArray()[0];
}

export function sameRelationIdentity(
	row: RelationRow,
	relation: WorkRecordRelation,
) {
	return (
		row.from_work_item_id === relation.fromWorkItemId &&
		row.to_work_item_id === relation.toWorkItemId &&
		row.relation_type === relation.relationType &&
		row.created_at === relation.createdAt
	);
}

export function sameSourceIdentity(
	row: SourceRow,
	source: WorkRecordSourceRef,
) {
	return (
		row.work_item_id === source.workItemId &&
		row.provider === source.provider &&
		row.external_id === source.externalId &&
		row.created_at === source.createdAt
	);
}

export function sourcePayload(source: WorkRecordSourceRef) {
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

export function commentPayload(comment: WorkRecordComment) {
	const { id: _id, workItemId: _item, createdAt: _at, ...rest } = comment;
	return stableStringify(rest);
}

export function sameIdentity(row: RecordRow, identity: WorkRecordIdentity) {
	const stored = JSON.parse(row.payload) as WorkRecordIdentity;
	return (
		stored.orgId === identity.orgId && row.created_at === identity.createdAt
	);
}

export function sameWakeIdentity(row: WakeRow, wake: WorkRecordWake) {
	return (
		row.work_item_id === wake.workItemId &&
		row.source_kind === wake.sourceKind &&
		row.source_id === wake.sourceId &&
		row.due_at === wake.dueAt
	);
}
