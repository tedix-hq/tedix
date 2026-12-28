import { getColumns, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { jsonRead, pgTextArray } from "../core-store/pg-sql";
import { kernelRuntimeRuns } from "../schema-pg/tables/kernel";

/** A bound value as a JSON document. */
export function jsonLiteral(value: unknown): SQL {
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("JSON values must be serializable");
	return sql`${text}::text::jsonb`;
}

/** `jsonb_set` over path/value pairs applied in order. */
export function jsonSetPaths(
	base: SQLWrapper,
	pairs: readonly (readonly [path: readonly string[], value: SQL])[],
): SQL {
	let document = sql`${base}`;
	for (const [path, value] of pairs)
		document = sql`jsonb_set(${document}, ${pgTextArray(path)}::text[], coalesce(${value}, 'null'::jsonb), true)`;
	return document;
}

/** Run-row columns readers select/return, without the unused lookup columns. */
export function kernelRunStoredColumns() {
	const {
		workItemId: _workItemId,
		targetTediId: _targetTediId,
		...columns
	} = getColumns(kernelRuntimeRuns);
	return columns;
}

/** The `work_item_id` column is a plain NULL; the ID is in the run metadata. */
export function runWorkItemId(): SQL {
	return jsonRead(kernelRuntimeRuns.metadata, ["workItemId"]);
}

/** Same for the `target_tedi_id` column. */
export function runTargetTediId(): SQL {
	return jsonRead(kernelRuntimeRuns.metadata, [
		"homeDelegation",
		"workOrder",
		"targetTediId",
	]);
}

/** Whether the text is a canonical ISO instant. */
export function canonicalIsoInstant(value: SQL): SQL {
	return sql`${value} ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'`;
}

/**
 * Text as comparable epoch seconds. A shape guard makes a malformed value NULL
 * instead of an error.
 */
export function instantSeconds(value: SQL): SQL {
	return sql`CASE WHEN ${value} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z)?$' AND pg_input_is_valid((${value})::text, 'timestamptz') THEN extract(epoch FROM (${value})::timestamptz) END`;
}
