import { and, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { isLogPartition } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { auditReadTable } from "../audit-delivery/tables";

const PROBE_LIMIT = 1001;
const indexes = new WeakMap<
	object,
	Promise<{ name: string; origin: string }[]>
>();

async function auditIndexes(db: DbQueryClient) {
	let names = indexes.get(db);
	if (!names) {
		names = db
			.all<{ name: string; origin: string }>(
				sql`PRAGMA index_list('audit_events')`,
			)
			.then((rows) => rows);
		indexes.set(db, names);
		// A transient failure must not poison this client's next read.
		void names.catch(() => indexes.delete(db));
	}
	return names;
}

/**
 * Exact IDs/actions use bounded probes before choosing the page's index.
 * Type-only pages try a recent sample, then merge per-ID pages; their cost
 * scales with distinct IDs and page width, not repeated events per ID.
 * All access/result filters come from the caller. No index hints reach
 * Postgres/outbox reads.
 */
export async function auditFilterCandidates(
	db: DbQueryClient,
	input: {
		organizationId: string;
		resourceType?: string;
		resourceId?: string;
		actions?: readonly string[];
		startDate?: string;
		endDate?: string;
	},
): Promise<
	| {
			condition: SQL;
			filtered?: boolean;
			table: (where: SQL | undefined, limit: number) => SQL;
	  }
	| undefined
> {
	if (
		!isLogPartition(db) ||
		(!input.resourceType && !input.resourceId && !input.actions?.length)
	)
		return undefined;
	const auditEvents = auditReadTable(db);
	const entries = await auditIndexes(db);
	const names = new Set(entries.map((row) => row.name));
	const primary = entries.find((row) => row.origin === "pk");
	if (!primary) return undefined;
	const resourceIndex = [
		"idx_audit_events_resource_logs",
		"idx_audit_events_resource",
	].find((name) => names.has(name));
	const actionIndex = [
		"idx_audit_events_action_timestamp_logs",
		"idx_audit_events_action_timestamp",
	].find((name) => names.has(name));
	const timeIndex = [
		"idx_audit_events_org_timestamp_logs",
		"idx_audit_events_org_timestamp",
	].find((name) => names.has(name));
	if (!timeIndex) return undefined;
	if (resourceIndex && input.resourceType && !input.resourceId) {
		if (actionIndex && input.actions?.length) {
			// A rare action must not cause a residual scan of a common type.
			// bound-params: callers validate action lists to at most 20 values.
			const actionQuery = sql`SELECT id FROM audit_events INDEXED BY ${sql.identifier(actionIndex)} WHERE ${and(
				inArray(auditEvents.action, [...input.actions]),
				input.startDate
					? gte(auditEvents.timestamp, new Date(input.startDate))
					: undefined,
				input.endDate
					? lte(auditEvents.timestamp, new Date(input.endDate))
					: undefined,
			)}`;
			const rows = await db.all<{ id: string }>(
				sql`SELECT id FROM (${actionQuery}) LIMIT ${PROBE_LIMIT}`,
			);
			if (rows.length < PROBE_LIMIT)
				return smallCandidatePage(actionQuery, primary.name, timeIndex);
		}
		const from = sql`audit_events INDEXED BY ${sql.identifier(resourceIndex)}`;
		// The existing index orders by id before time. Seek each distinct id,
		// then take its own page in time order. The union contains the global
		// page, including offset/cursor, without sorting older rows per key.
		// NULL and empty resource ids remain distinct and visible.
		const range = and(
			eq(auditEvents.organizationId, input.organizationId),
			input.startDate
				? gte(auditEvents.timestamp, new Date(input.startDate))
				: undefined,
			input.endDate
				? lte(auditEvents.timestamp, new Date(input.endDate))
				: undefined,
		);
		return {
			condition: sql`1`,
			filtered: true,
			// A bounded recent sample avoids enumerating millions of distinct ids
			// for a common type. Gate both branches in this same statement, so a
			// concurrent write cannot make a previously selected page incomplete.
			// Stop after 1,001 keys: high-cardinality types use time order instead
			// of doing a page lookup and sort for every distinct resource id.
			table: (where, limit) => sql`(WITH RECURSIVE recent AS MATERIALIZED (
				SELECT * FROM audit_events INDEXED BY ${sql.identifier(timeIndex)} WHERE ${range}
				ORDER BY timestamp DESC, id DESC LIMIT ${Math.max(PROBE_LIMIT, limit)}
			), matched_recent AS MATERIALIZED (
				SELECT * FROM recent AS audit_events WHERE ${where ?? sql`1`}
			), gate AS MATERIALIZED (
				SELECT count(*) AS size, (SELECT count(*) FROM recent) < ${Math.max(PROBE_LIMIT, limit)} AS complete FROM matched_recent
			), resource_ids(value, n) AS (
				SELECT (SELECT min(resource_id) FROM ${from} WHERE organization_id = ${input.organizationId} AND resource_type = ${input.resourceType}), 1 FROM gate WHERE gate.size < ${limit} AND NOT gate.complete
				UNION ALL SELECT (SELECT min(resource_id) FROM ${from} WHERE organization_id = ${input.organizationId} AND resource_type = ${input.resourceType} AND resource_id > resource_ids.value), n + 1 FROM resource_ids WHERE value IS NOT NULL AND n < ${PROBE_LIMIT}
			), keys(value) AS (
				SELECT value FROM resource_ids WHERE value IS NOT NULL
				UNION ALL SELECT NULL FROM gate WHERE gate.size < ${limit} AND NOT gate.complete AND EXISTS (SELECT 1 FROM ${from} WHERE organization_id = ${input.organizationId} AND resource_type = ${input.resourceType} AND resource_id IS NULL)
			)
			SELECT audit_events.* FROM gate CROSS JOIN matched_recent AS audit_events WHERE gate.size >= ${limit} OR gate.complete
			UNION ALL SELECT audit_events.* FROM gate CROSS JOIN (SELECT count(*) AS size FROM keys) AS key_gate CROSS JOIN keys CROSS JOIN audit_events INDEXED BY ${sql.identifier(primary.name)}
			WHERE gate.size < ${limit} AND NOT gate.complete AND key_gate.size < ${PROBE_LIMIT} AND id IN (SELECT id FROM ${from} WHERE organization_id = ${input.organizationId} AND resource_type = ${input.resourceType} AND resource_id IS keys.value AND ${where ?? sql`1`}
			ORDER BY timestamp DESC, id DESC LIMIT ${limit})
UNION ALL SELECT audit_events.* FROM gate CROSS JOIN (SELECT count(*) AS size FROM keys) AS key_gate CROSS JOIN (
SELECT * FROM audit_events INDEXED BY ${sql.identifier(timeIndex)} WHERE ${where ?? sql`1`} ORDER BY timestamp DESC, id DESC LIMIT ${limit}
) AS audit_events WHERE gate.size < ${limit} AND NOT gate.complete AND key_gate.size >= ${PROBE_LIMIT}
			) AS audit_events`,
		};
	}
	const time = [
		input.startDate
			? gte(auditEvents.timestamp, new Date(input.startDate))
			: undefined,
		input.endDate
			? lte(auditEvents.timestamp, new Date(input.endDate))
			: undefined,
	];
	const probes: SQL[] = [];
	if (resourceIndex && (input.resourceType || input.resourceId)) {
		const from = sql`audit_events INDEXED BY ${sql.identifier(resourceIndex)}`;
		// bound-params: the IN operand is a subquery, not a bound value list.
		const type = input.resourceType
			? eq(auditEvents.resourceType, input.resourceType)
			: inArray(
					auditEvents.resourceType,
					sql`(WITH RECURSIVE types(value) AS (
				SELECT min(resource_type) FROM ${from} WHERE organization_id = ${input.organizationId}
				UNION ALL SELECT (SELECT min(resource_type) FROM ${from} WHERE organization_id = ${input.organizationId} AND resource_type > types.value) FROM types WHERE value IS NOT NULL
			) SELECT value FROM types WHERE value IS NOT NULL)`,
				);
		// With type alone, time is not contiguous in the resource index. Probe
		// its candidates without a residual time scan; the final page still
		// applies the requested time bounds.
		probes.push(
			sql`SELECT id FROM ${from} WHERE ${and(eq(auditEvents.organizationId, input.organizationId), type, input.resourceId ? eq(auditEvents.resourceId, input.resourceId) : undefined, ...(input.resourceId ? time : []))}`,
		);
	}
	if (actionIndex && input.actions?.length) {
		// Bound the global action candidates before applying tenant/residual
		// filters: an action common in another tenant cannot make a probe scan
		// the entire index looking for this tenant's nonexistent events.
		// bound-params: action lists are validated to at most 20 by callers.
		// IN performs one index seek per action without D1's five-term UNION cap.
		probes.push(
			sql`SELECT id FROM audit_events INDEXED BY ${sql.identifier(actionIndex)} WHERE ${and(inArray(auditEvents.action, [...input.actions]), ...time)}`,
		);
	}
	let best: { query: SQL; size: number } | undefined;
	for (const query of probes) {
		const rows = await db.all<{ id: string }>(
			sql`SELECT id FROM (${query}) LIMIT ${PROBE_LIMIT}`,
		);
		if (rows.length < PROBE_LIMIT && (!best || rows.length < best.size))
			best = { query, size: rows.length };
		if (best?.size === 0) break;
	}
	const chosen = best?.query;
	return chosen
		? smallCandidatePage(chosen, primary.name, timeIndex)
		: undefined;
}

function smallCandidatePage(
	chosen: SQL,
	primaryName: string,
	timeName: string,
) {
	return {
		condition: sql`1`,
		// Recheck in the page statement: concurrent writes must neither
		// truncate results nor turn the small sort into a large one.
		table: (
			where: SQL | undefined,
			limit: number,
		) => sql`(WITH candidates AS MATERIALIZED (
SELECT id FROM (${chosen}) LIMIT ${PROBE_LIMIT}
)
SELECT audit_events.* FROM (
SELECT count(*) AS size FROM candidates HAVING count(*) < ${PROBE_LIMIT}
) AS gate CROSS JOIN audit_events INDEXED BY ${sql.identifier(primaryName)}
WHERE id IN (SELECT id FROM candidates)
UNION ALL SELECT audit_events.* FROM (
SELECT count(*) AS size FROM candidates HAVING count(*) >= ${PROBE_LIMIT}
) AS gate CROSS JOIN (
SELECT * FROM audit_events INDEXED BY ${sql.identifier(timeName)}
WHERE ${where ?? sql`1`} ORDER BY timestamp DESC, id DESC
LIMIT ${Math.max(PROBE_LIMIT, limit)}
) AS audit_events
) AS audit_events`,
	};
}
