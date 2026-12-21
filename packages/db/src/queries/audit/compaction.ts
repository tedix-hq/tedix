import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, desc, eq, or } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { indexedIdPredicates, jsonRead } from "../../core-store/dialect";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { auditEvents } from "../../schema/audit-events";
import { chunkForBoundParams } from "../../utils/batch";
import { toJsonValue } from "../../utils/json";
import { readProjectedAuditEventsByIds } from "../audit-delivery/read";

/**
 * The part of an audit row the logs copy can hold. The logs store keeps whole
 * seconds and derives trace_id from metadata, while a Postgres main store keeps
 * milliseconds and its own trace_id column, which the copy does not write.
 */
function copiedAuditFields({
	traceId: _traceId,
	timestamp,
	...row
}: typeof auditEvents.$inferSelect) {
	return toJsonValue({
		...row,
		timestamp: Math.floor(new Date(timestamp).getTime() / 1000),
	});
}

/** Keep atomic batch receipts in main until their complete log copy is verified. */
export async function moveRoutineAuditEventsToLogs(
	db: DbQueryClient,
): Promise<number> {
	const logs = getLogStores(db)?.logs;
	if (!logs) return 0;
	const table = coreTable(db, auditEvents);
	// Separate action seeks keep old expiry receipts from starving approvals.
	// New receipts move first; spare capacity drains the historical backlog.
	const rows = (
		await Promise.all(
			["approval.approved", "interaction.expiry.run"].map((action) =>
				db
					.select()
					.from(table)
					.where(
						and(
							eq(table.action, action),
							action === "approval.approved"
								? or(
										eq(table.actorId, "policy"),
										eq(jsonRead(db, table.metadata, ["resolvedBy"]), "policy"),
										eq(
											jsonRead(db, table.metadata, ["resolverProvenance"]),
											"policy",
										),
									)
								: undefined,
						),
					)
					.orderBy(desc(table.timestamp))
					.limit(250),
			),
		)
	).flat();
	if (!rows.length) return 0;
	// 250 approvals per two-minute tick exceeds the observed ~34 rows/minute.
	// Copy before delete; a failed copy or interrupted drain is safe to replay.
	const [first, ...rest] = chunkForBoundParams(rows, 8).map((chunk) =>
		logs
			.insert(auditEvents)
			.values(chunk.map(({ traceId: _traceId, ...row }) => row))
			.onConflictDoNothing(),
	);
	if (first) await logs.batch([first, ...rest]);
	const ids = rows.map((row) => row.id);
	const copied = await readProjectedAuditEventsByIds(logs, ids);
	const byId = new Map(copied.map((row) => [row.id, row]));
	for (const row of rows) {
		const copied = byId.get(row.id);
		if (
			!copied ||
			stableStringify(copiedAuditFields(row)) !==
				stableStringify(copiedAuditFields(copied))
		)
			throw new Error(`Routine audit log copy mismatch: ${row.id}`);
	}
	const [deleteFirst, ...deleteRest] = indexedIdPredicates(
		db,
		table.id,
		ids,
	).map((predicate) => db.delete(table).where(predicate));
	if (deleteFirst) {
		if (deleteRest.length) await db.batch([deleteFirst, ...deleteRest]);
		else await deleteFirst;
	}
	return rows.length;
}
