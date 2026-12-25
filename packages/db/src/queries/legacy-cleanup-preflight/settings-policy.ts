import { sql, type SQL } from "drizzle-orm";
import type { PreflightCheck } from "./types";

const X402_SHORT_NETWORKS = sql`(VALUES
	('base', 'eip155:8453'),
	('base-sepolia', 'eip155:84532'),
	('ethereum', 'eip155:1'),
	('sepolia', 'eip155:11155111'),
	('solana-devnet', 'solana:devnet'),
	('solana-mainnet', 'solana:mainnet')) AS m(legacy, caip)`;

/** A decimal amount as numeric, or NULL when the stored text is not one. */
function amount(column: string): SQL {
	return sql.raw(
		`CASE WHEN ${column} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${column}::numeric END`,
	);
}

/** Report 1 (Work 5f4c9376): payment policies by network and revision-zero user configs. */
export function settingsPolicyPreflightChecks(): PreflightCheck[] {
	const max = amount("p.max_amount");
	const perTransaction = amount("p.max_transaction_amount");
	return [
		{
			check: "mcp_payment_policies by network",
			statement: sql`SELECT p.network AS network,
				(m.legacy IS NOT NULL) AS "shortName",
				count(*)::int AS policies,
				count(*) FILTER (WHERE p.enabled)::int AS enabled,
				count(*) FILTER (WHERE p.enabled AND p.mode = 'enforce'
					AND p.window_seconds > 0 AND ${max} IS NOT NULL)::int AS "enabledWithEnforcedWindowCap",
				count(*) FILTER (WHERE p.enabled AND p.mode = 'enforce'
					AND ${perTransaction} IS NOT NULL)::int AS "enabledWithEnforcedTransactionCap",
				count(*) FILTER (WHERE p.max_transaction_amount IS NOT NULL
					AND ${perTransaction} IS NULL)::int AS "unparsedTransactionCaps"
				FROM mcp_payment_policies AS p
				LEFT JOIN ${X402_SHORT_NETWORKS} ON m.legacy = p.network
				GROUP BY p.network, m.legacy ORDER BY p.network`,
		},
		{
			check: "user_configs at revision 0",
			statement: sql`SELECT count(*)::int AS rows FROM user_configs WHERE revision = 0`,
		},
	];
}
