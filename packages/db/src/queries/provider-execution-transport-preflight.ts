import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { providerExecutionAttempts } from "../schema-pg/core";

// Candidate for the Postgres CHECK. IS TRUE rejects UNKNOWN as well as FALSE.
export const providerExecutionTransportMatches = `(CASE provider
	WHEN 'azure-openai' THEN
		length(provider_resource) BETWEEN 1 AND 300
		AND provider_resource !~ '[^a-zA-Z0-9-]'
		AND provider_origin = 'https://' ||
			translate(provider_resource, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ||
			'.openai.azure.com'
		AND length(request_model) BETWEEN 1 AND 300
		AND deployment = request_model
		AND api_kind IN ('azure-chat', 'azure-responses')
		AND (
			(transport_kind IN ('gateway-https', 'gateway-binding')
				AND length(btrim(gateway_account_id)) > 0
				AND length(btrim(gateway_id)) > 0)
			OR (transport_kind = 'direct-https'
				AND gateway_account_id IS NULL AND gateway_id IS NULL)
		)
	WHEN 'typesafe' THEN
		api_kind = 'typesafe-systemone'
		AND provider_resource IS NULL AND deployment IS NULL
		AND (
			(transport_kind = 'direct-https'
				AND request_model = 'jev-1.13.0'
				AND provider_origin = 'https://api.typesafe.ai'
				AND gateway_account_id IS NULL AND gateway_id IS NULL)
			OR (transport_kind = 'cloudflare-ai-https'
				AND request_model = 'typesafe/jev' AND provider_origin IS NULL
				AND length(btrim(gateway_account_id)) > 0
				AND length(btrim(gateway_id)) > 0)
		)
	ELSE TRUE
END) IS TRUE`;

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
