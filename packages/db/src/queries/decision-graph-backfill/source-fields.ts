import { type SQLWrapper, sql } from "drizzle-orm";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";

const NULL_SOURCE_FIELD = sql`NULL`;

/** Every phase projects the same raw, uniquely named source columns. */
export function sourceFields(fields: {
	id: SQLWrapper;
	at: SQLWrapper;
	subjectId: SQLWrapper;
	targetId?: SQLWrapper;
	extraId?: SQLWrapper;
	data?: SQLWrapper;
}) {
	return {
		id: sql<string>`${fields.id}`.as("id"),
		at: sql<string>`${fields.at}`.as("at"),
		subjectId: sql<string | null>`${fields.subjectId}`.as("subjectId"),
		targetId: sql<string | null>`${fields.targetId ?? NULL_SOURCE_FIELD}`.as(
			"targetId",
		),
		extraId: sql<string | null>`${fields.extraId ?? NULL_SOURCE_FIELD}`.as(
			"extraId",
		),
		data: sql<string | null>`${fields.data ?? NULL_SOURCE_FIELD}`.as("data"),
	};
}

export function userIdField(type: SQLWrapper, id: SQLWrapper) {
	return sql`CASE WHEN ${type}='user' THEN ${id} END`;
}

export function cancelledCardMetadataField(
	db: DbQueryClient,
	status: SQLWrapper,
	metadata: SQLWrapper,
) {
	const text = coreStore(db) === "postgres" ? sql`${metadata}::text` : metadata;
	return sql`CASE WHEN ${status}='cancelled' THEN ${text} END`;
}

export function evidenceTargetKindField(workItemId: SQLWrapper) {
	return sql`CASE WHEN ${workItemId} IS NULL THEN 'output' ELSE 'work_item' END`;
}
