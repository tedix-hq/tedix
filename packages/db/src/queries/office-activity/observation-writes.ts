import { and, eq, sql } from "drizzle-orm";
import type { OfficeActivityRow } from "@tedix/api-contract/schemas/office-activity";
import type { DbQueryClient } from "../../query-client";
import { OFFICE_SNAPSHOT_NAMESPACE, officeSnapshotKey } from "./snapshot-key";
import { userConfigs } from "../../schema-pg/tables/organizations";

/** Supervisor reply rows keep their own share, so busy hooks cannot evict them. */
const OFFICE_HOOK_LIMIT = 150;
const OFFICE_SUPERVISOR_LIMIT = 50;
export const OFFICE_HISTORY_MS = 24 * 60 * 60 * 1000;

function observationValue(row: OfficeActivityRow, cutoff: string) {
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
	const key = officeSnapshotKey(owner);
	const cutoff = new Date(Date.parse(now) - OFFICE_HISTORY_MS).toISOString();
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
				value: observationValue(row, cutoff),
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
	const rows = await db
		.delete(userConfigs)
		.where(sql`${userConfigs.id} IN (
 SELECT id FROM user_configs WHERE namespace = ${OFFICE_SNAPSHOT_NAMESPACE} AND updated_at < ${new Date(Date.parse(now) - OFFICE_HISTORY_MS).toISOString()}
 ORDER BY updated_at, id LIMIT 200
 )`)
		.returning({ id: userConfigs.id });
	return rows.length;
}
