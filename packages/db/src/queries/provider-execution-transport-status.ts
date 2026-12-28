import { and, gte, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { providerExecutionAttempts } from "../schema-pg/core";
import { providerExecutionTransportConstraint } from "../schema-pg/provider-execution-transport-check";

/** The constraint rollout state from the database catalog, even when absent. */
export function readProviderExecutionTransportConstraintStatus(
	db: DbQueryClient,
) {
	return db.all<{
		database_time: string;
		is_replica: boolean;
		convalidated: boolean | null;
	}>(sql`SELECT clock_timestamp()::text AS database_time,
		pg_is_in_recovery() AS is_replica,
		(SELECT convalidated FROM pg_catalog.pg_constraint
			WHERE conrelid = 'public.provider_execution_attempts'::regclass
				AND conname = ${providerExecutionTransportConstraint}
				AND contype = 'c') AS convalidated`);
}

/** Receipts the constraint applies to, by UTC hour, for the last six hours. */
export function readProviderExecutionTransportTraffic(
	db: DbQueryClient,
	now: Date,
) {
	const { provider, authorizedAt } = providerExecutionAttempts;
	const since = new Date(now.getTime() - 6 * 60 * 60_000).toISOString();
	const hour = sql<string>`left(${authorizedAt}, 13)`;
	return db
		.select({
			hour: hour.as("hour"),
			provider,
			receipts: sql<number>`count(*)`.mapWith(Number).as("receipts"),
			first_authorized_at: sql<string>`min(${authorizedAt})`.as(
				"first_authorized_at",
			),
			last_authorized_at: sql<string>`max(${authorizedAt})`.as(
				"last_authorized_at",
			),
		})
		.from(providerExecutionAttempts)
		.where(
			and(
				gte(authorizedAt, since),
				inArray(provider, ["azure-openai", "typesafe"]),
			),
		)
		.groupBy(hour, provider)
		.orderBy(hour, provider);
}
