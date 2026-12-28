import { and, gte, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { providerExecutionAttempts } from "../schema-pg/core";
import {
	providerExecutionTransportConstraint,
	providerExecutionTransportMatches,
} from "../schema-pg/provider-execution-transport-check";

/** Counts and time bounds for violating groups on the read-only replica client. */
export async function readProviderExecutionTransportPreflight(
	db: DbQueryClient,
	limit: number,
) {
	const { provider, transportKind, apiKind, authorizedAt } =
		providerExecutionAttempts;
	const query = db
		.select({
			provider,
			transport_kind: transportKind,
			api_kind: apiKind,
			violations: sql<number>`count(*)`.mapWith(Number).as("violations"),
			min_authorized_at: sql<string>`min(${authorizedAt})`.as(
				"min_authorized_at",
			),
			max_authorized_at: sql<string>`max(${authorizedAt})`.as(
				"max_authorized_at",
			),
		})
		.from(providerExecutionAttempts)
		.where(
			sql`${provider} IN ('azure-openai', 'typesafe') AND NOT (${sql.raw(providerExecutionTransportMatches)})`,
		)
		.groupBy(provider, transportKind, apiKind)
		.orderBy(provider, transportKind, apiKind)
		.limit(limit);
	// Hyperdrive keeps these statements on one origin connection for the transaction.
	const [, , , , [database], groups] = await db.batch([
		db.run(sql`BEGIN READ ONLY`),
		db.run(sql`SET LOCAL statement_timeout = '6s'`),
		db.run(sql`SET LOCAL max_parallel_workers_per_gather = 0`),
		db.run(sql`SET LOCAL jit = off`),
		db.all<{
			database_time: string;
			is_replica: boolean;
			read_only: boolean;
			statement_timeout_ms: number;
		}>(sql`SELECT clock_timestamp()::text AS database_time,
			pg_is_in_recovery() AS is_replica,
			current_setting('transaction_read_only') = 'on' AS read_only,
			(extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::int
				AS statement_timeout_ms`),
		query,
		db.run(sql`COMMIT`),
	]);
	if (!database?.read_only || database.statement_timeout_ms !== 6_000)
		throw new Error("Postgres did not apply the preflight transaction limits");
	return { database, groups };
}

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
