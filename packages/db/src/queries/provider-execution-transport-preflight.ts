import { sql } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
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

/** Counts and time bounds for violating groups on a dedicated read-only client. */
export function readProviderExecutionTransportPreflight(
	db: DbQueryClient,
	input: { limit: number; statementTimeoutMs: number },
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
		.limit(input.limit);
	return withinStatementBudget(db, query, input.statementTimeoutMs, {
		serial: true,
		noJit: true,
	});
}
