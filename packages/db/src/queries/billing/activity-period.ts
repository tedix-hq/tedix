import { type SQL, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { tediCallCosts } from "../../schema-pg/tables/tedis";
import type { externalAgentAttributions } from "../../schema/external-agent-identity";

export interface BillingActivityPeriod {
	organizationId: string;
	/** Period bounds as UTC ISO text: [periodStart, periodEnd). */
	periodStart: string;
	periodEnd: string;
}

/**
 * Normalize both legacy UTC text and ISO timestamps to UTC seconds.
 */
function periodTimestamp(value: SQL): SQL {
	return sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`;
}

export function inPeriod(
	value: SQL,
	params: BillingActivityPeriod,
	normalize: boolean,
): SQL[] {
	const column = normalize ? periodTimestamp(value) : value;
	const start = normalize
		? periodTimestamp(sql`${params.periodStart}`)
		: sql`${params.periodStart}`;
	const end = normalize
		? periodTimestamp(sql`${params.periodEnd}`)
		: sql`${params.periodEnd}`;
	return [sql`${column} >= ${start}`, sql`${column} < ${end}`];
}

export interface ActivityRow {
	agentId: string | null;
	lastAt: string | null;
}

/** Merge per-agent rows from several sources into id → latest activity. */
export function mergeActivity(
	rows: readonly ActivityRow[],
): Map<string, string> {
	const latest = new Map<string, string>();
	for (const row of rows) {
		if (!row.agentId || !row.lastAt) continue;
		const current = latest.get(row.agentId);
		if (!current || row.lastAt > current) latest.set(row.agentId, row.lastAt);
	}
	return latest;
}

export function readLatestAgentActivity(
	store: DbQueryClient,
	{ organizationId, periodStart, periodEnd }: BillingActivityPeriod,
	table: typeof externalAgentAttributions | typeof tediCallCosts,
	orgColumn: { name: string },
	agentColumn: { name: string },
	timeColumn: { name: string },
) {
	const org = sql.identifier(orgColumn.name);
	const agent = sql.identifier(agentColumn.name);
	const time = sql.identifier(timeColumn.name);
	// Seek to each distinct agent and its last receipt in the period. Reading
	// the IDs from receipts also preserves historical IDs absent from the directory.
	return store.all<ActivityRow>(sql`
		WITH RECURSIVE agents(agent_id) AS (
			SELECT (
				SELECT ${agent} FROM ${table} WHERE ${org} = ${organizationId}
				ORDER BY ${agent} LIMIT 1
			)
			UNION ALL
			SELECT (
				SELECT receipt.${agent}
				FROM ${table} AS receipt
				WHERE receipt.${org} = ${organizationId}
					AND receipt.${agent} > agents.agent_id
				ORDER BY receipt.${agent} LIMIT 1
			)
			FROM agents
			WHERE agent_id IS NOT NULL
		)
		SELECT agents.agent_id AS "agentId", (
			SELECT receipt.${time}
			FROM ${table} AS receipt
			WHERE receipt.${org} = ${organizationId}
				AND receipt.${agent} = agents.agent_id
				AND receipt.${time} >= ${periodStart}
				AND receipt.${time} < ${periodEnd}
			ORDER BY receipt.${time} DESC LIMIT 1
		) AS "lastAt"
		FROM agents
		WHERE agent_id IS NOT NULL
	`);
}
