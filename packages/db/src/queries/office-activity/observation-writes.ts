import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { and, eq, sql } from "drizzle-orm";
import type { OfficeActivityRow } from "@tedix/api-contract/schemas/office-activity";
import type { DbQueryClient } from "../../query-client";
import { userConfigs as schemaUserConfigs } from "../../schema/user-configs";
import { OFFICE_SNAPSHOT_NAMESPACE, officeSnapshotKey } from "./snapshot-key";

/** Supervisor reply rows keep their own share, so busy hooks cannot evict them. */
const OFFICE_HOOK_LIMIT = 150;
const OFFICE_SUPERVISOR_LIMIT = 50;
export const OFFICE_HISTORY_MS = 24 * 60 * 60 * 1000;

function postgresObservationValue(
	db: DbQueryClient,
	row: OfficeActivityRow,
	cutoff: string,
) {
	const userConfigs = coreTable(db, schemaUserConfigs);
	const sameReport =
		row.source === "hook"
			? sql`value->>'source' = 'hook' AND value->>'host' = ${row.host}
		AND value->>'sessionKey' = ${row.sessionKey} AND value->>'trigger' = ${row.trigger}
		AND COALESCE(value->>'reportedState', '') = ${row.reportedState ?? ""}
		AND value->>'at' >= ${cutoff}`
			: sql`false`;
	const incoming = sql`excluded.value->'rows'->0`;
	const merged =
		row.source !== "hook"
			? incoming
			: sql`${incoming} || jsonb_build_object(
		'occurrences', LEAST(1000000, ${row.occurrences}::numeric + COALESCE((SELECT SUM((value->>'occurrences')::numeric) FROM matched), 0)),
		'firstAt', LEAST(${row.firstAt ?? row.at}::text, COALESCE((SELECT MIN(COALESCE(value->>'firstAt', value->>'at')) FROM matched), ${row.at}::text)),
		'at', GREATEST(${row.at}::text, COALESCE((SELECT MAX(value->>'at') FROM matched), ''))
	)`;
	return sql`(WITH stored AS (
		SELECT value FROM jsonb_array_elements(COALESCE(${userConfigs.value}->'rows', '[]'::jsonb)) AS old(value)
	), matched AS (SELECT value FROM stored WHERE ${sameReport}),
	duplicate AS (SELECT 1 FROM stored WHERE value->>'id' = ${row.id}),
	candidates AS (
		SELECT value FROM stored WHERE EXISTS (SELECT 1 FROM duplicate) OR NOT (${sameReport})
		UNION ALL SELECT ${merged} WHERE NOT EXISTS (SELECT 1 FROM duplicate)
	), ranked AS (
		SELECT value, ROW_NUMBER() OVER (PARTITION BY value->>'source' = 'supervisor'
		ORDER BY value->>'at' DESC, value->>'id' DESC) AS position
		FROM candidates WHERE value->>'at' >= ${cutoff}
	)
	SELECT jsonb_build_object('rows', COALESCE(jsonb_agg(value ORDER BY value->>'at' DESC, value->>'id' DESC), '[]'::jsonb))
	FROM ranked WHERE position <= CASE WHEN value->>'source' = 'supervisor' THEN ${OFFICE_SUPERVISOR_LIMIT}::integer ELSE ${OFFICE_HOOK_LIMIT}::integer END)`;
}

/** One bounded personal snapshot per tenant, never an append-only event ledger.
 * SQL merges against the stored value, so overlapping hooks cannot lose rows.
 * A hook row replaces the earlier row with the same session, trigger and
 * reported state, adding its count and keeping the first time. Without this an
 * OpenCode session reporting every few seconds filled the whole snapshot in
 * minutes. Reads also enforce age: an offline reporter cannot extend retention.
 */
export async function recordOfficeObservation(
	db: DbQueryClient,
	owner: { organizationId: string; userId: string },
	row: OfficeActivityRow,
	now: string,
) {
	const userConfigs = coreTable(db, schemaUserConfigs);
	const key = officeSnapshotKey(owner);
	const cutoff = new Date(Date.parse(now) - OFFICE_HISTORY_MS).toISOString();
	const stored = sql`json_each(${userConfigs.value}, '$.rows')`;
	const field = (alias: string, path: string) =>
		sql`json_extract(${sql.identifier(alias)}.value, ${`$.${path}`})`;
	const sameReport = (alias: string) =>
		row.source === "hook"
			? sql`(${field(alias, "source")} = 'hook' AND ${field(alias, "host")} = ${row.host} AND ${field(alias, "sessionKey")} = ${row.sessionKey} AND ${field(alias, "trigger")} = ${row.trigger} AND COALESCE(${field(alias, "reportedState")}, '') = ${row.reportedState ?? ""} AND ${field(alias, "at")} >= ${cutoff})`
			: sql`0`;
	const duplicate = sql`EXISTS (SELECT 1 FROM ${stored} dup WHERE ${field("dup", "id")} = ${row.id})`;
	const incoming = sql`json_extract(excluded.value, '$.rows[0]')`;
	const merged =
		row.source !== "hook"
			? incoming
			: sql`json_set(${incoming},
 '$.occurrences', MIN(1000000, ${row.occurrences} + COALESCE((SELECT SUM(${field("m", "occurrences")}) FROM ${stored} m WHERE ${sameReport("m")}), 0)),
 '$.firstAt', MIN(${row.firstAt ?? row.at}, COALESCE((SELECT MIN(COALESCE(${field("m", "firstAt")}, ${field("m", "at")})) FROM ${stored} m WHERE ${sameReport("m")}), ${row.at})),
 '$.at', MAX(${row.at}, COALESCE((SELECT MAX(${field("m", "at")}) FROM ${stored} m WHERE ${sameReport("m")}), ''))
)`;
	await db
		.insert(userConfigs)
		.values({
			id: crypto.randomUUID(),
			...key,
			value: { rows: [row] },
			revision: 1,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [userConfigs.userId, userConfigs.namespace, userConfigs.key],
			set: {
				value:
					coreStore(db) === "postgres"
						? postgresObservationValue(db, row, cutoff)
						: sql`json_object('rows', json((SELECT json_group_array(json(value)) FROM (
 SELECT value FROM (
 SELECT value, json_extract(value, '$.source') AS source, ROW_NUMBER() OVER (
 PARTITION BY json_extract(value, '$.source') = 'supervisor'
 ORDER BY json_extract(value, '$.at') DESC, json_extract(value, '$.id') DESC
 ) AS position FROM (
 SELECT old.value AS value FROM ${stored} old WHERE ${duplicate} OR NOT ${sameReport("old")}
 UNION ALL SELECT ${merged} AS value WHERE NOT ${duplicate}
 ) WHERE json_extract(value, '$.at') >= ${cutoff}
 ) WHERE position <= CASE WHEN source = 'supervisor' THEN ${OFFICE_SUPERVISOR_LIMIT} ELSE ${OFFICE_HOOK_LIMIT} END
 ORDER BY json_extract(value, '$.at') DESC, json_extract(value, '$.id') DESC
))))`,
				revision: sql`${userConfigs.revision} + 1`,
				updatedAt: now,
			},
		});
}

/** Explicitly erase expired snapshots on the existing write path; no sweeper. */
export async function pruneOfficeObservations(
	db: DbQueryClient,
	owner: { userId: string; organizationId: string },
	now: string,
) {
	const userConfigs = coreTable(db, schemaUserConfigs);
	await db
		.delete(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, owner.userId),
				eq(userConfigs.namespace, OFFICE_SNAPSHOT_NAMESPACE),
				eq(userConfigs.key, owner.organizationId),
				sql`${userConfigs.updatedAt} < ${new Date(Date.parse(now) - OFFICE_HISTORY_MS).toISOString()}`,
			),
		);
}

/** Existing retention tick only; a capped delete cannot starve the main ledger cleanup. */
export async function pruneExpiredOfficeSnapshots(
	db: DbQueryClient,
	now: string,
) {
	const userConfigs = coreTable(db, schemaUserConfigs);
	const rows = await db
		.delete(userConfigs)
		.where(sql`${userConfigs.id} IN (
 SELECT id FROM user_configs WHERE namespace = ${OFFICE_SNAPSHOT_NAMESPACE} AND updated_at < ${new Date(Date.parse(now) - OFFICE_HISTORY_MS).toISOString()}
 ORDER BY updated_at, id LIMIT 200
 )`)
		.returning({ id: userConfigs.id });
	return rows.length;
}
