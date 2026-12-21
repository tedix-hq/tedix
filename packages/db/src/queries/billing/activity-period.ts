import { type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type { externalAgentAttributions } from "../../schema/external-agent-identity";
import type { tediCallCosts } from "../../schema/tedi-usage";

export interface BillingActivityPeriod {
	organizationId: string;
	/** Period bounds as UTC ISO text: [periodStart, periodEnd). */
	periodStart: string;
	periodEnd: string;
}

/**
 * Mixed-format timestamp normalized to UTC seconds: `datetime()` on D1,
 * a validity-guarded timestamptz cast on Postgres. Same trade-off as
 * `skillRunTimestamp` — reads both `YYYY-MM-DD HH:MM:SS` and ISO text.
 */
function periodTimestamp(db: DbClient, value: SQL): SQL {
	return coreStore(db) === "postgres"
		? sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`
		: sql`datetime(${value})`;
}

export function inPeriod(
	db: DbClient,
	value: SQL,
	params: BillingActivityPeriod,
	normalize: boolean,
): SQL[] {
	const column = normalize ? periodTimestamp(db, value) : value;
	const start = normalize
		? periodTimestamp(db, sql`${params.periodStart}`)
		: sql`${params.periodStart}`;
	const end = normalize
		? periodTimestamp(db, sql`${params.periodEnd}`)
		: sql`${params.periodEnd}`;
	return [sql`${column} >= ${start}`, sql`${column} < ${end}`];
}

interface ActivityRow {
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
	// A logs partition can overlap the period but contain only older receipts
	// for this tenant. One org/time index seek then avoids walking its agents.
	const hasPeriodReceipts =
		coreStore(store) === "postgres"
			? sql``
			: sql`
		WHERE EXISTS (
			SELECT 1 FROM ${table}
			WHERE ${org} = ${organizationId}
				AND ${time} >= ${periodStart} AND ${time} < ${periodEnd}
		)`;
	// Seek to each distinct agent and its last receipt in the period. Reading
	// the IDs from receipts also preserves historical IDs absent from the directory.
	return store.all<ActivityRow>(sql`
		WITH RECURSIVE agents(agent_id) AS (
			SELECT (SELECT MIN(${agent}) FROM ${table} WHERE ${org} = ${organizationId})
			${hasPeriodReceipts}
			UNION ALL
			SELECT (
				SELECT MIN(receipt.${agent})
				FROM ${table} AS receipt
				WHERE receipt.${org} = ${organizationId}
					AND receipt.${agent} > agents.agent_id
			)
			FROM agents
			WHERE agent_id IS NOT NULL
		)
		SELECT agents.agent_id AS "agentId", (
			SELECT MAX(receipt.${time})
			FROM ${table} AS receipt
			WHERE receipt.${org} = ${organizationId}
				AND receipt.${agent} = agents.agent_id
				AND receipt.${time} >= ${periodStart}
				AND receipt.${time} < ${periodEnd}
		) AS "lastAt"
		FROM agents
		WHERE agent_id IS NOT NULL
	`);
}
