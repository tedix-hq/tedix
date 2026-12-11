import { and, desc, eq, gte, isNull, like, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedis";
import { BEDROCK_METER_GATEWAY_ID } from "./bedrock-usage";

/** Ledger rows of runner Attempts that ran on an organization's own key or gateway. */
export const OWN_KEY_ATTEMPT_GATEWAY_ID = "provider-key-attempt";

type ProviderKeySpendParams = {
	organizationId: string;
	/** Provider identity of the executions the key paid for. */
	provider:
		| "aws-bedrock"
		| "azure-openai"
		| "anthropic"
		| "openai"
		| "tenant"
		| "workers-ai";
	/**
	 * The AWS account, Azure resource or Cloudflare account the key belongs to,
	 * as recorded on each execution; null for Anthropic, OpenAI and gateway
	 * calls, whose executions record none.
	 */
	providerResource: string | null;
	/**
	 * Calls to one of the organization's own gateways: its provider id
	 * (`gateway/<name>`), which starts the request model of each of its calls.
	 */
	gatewayProviderId?: string;
	/** Start of the spend window (ISO-8601). */
	since: string;
};

function keyCallsWhere(
	cost: ReturnType<typeof coreTable<typeof schemaTediCallCosts>>,
	execution: ReturnType<
		typeof coreTable<typeof schemaProviderExecutionAttempts>
	>,
	params: ProviderKeySpendParams,
	since: string | null,
) {
	return and(
		eq(cost.orgId, params.organizationId),
		since ? gte(cost.snapshotAt, since) : undefined,
		eq(cost.provider, params.provider),
		eq(execution.organizationId, params.organizationId),
		eq(execution.provider, params.provider),
		eq(execution.settlementMode, "external"),
		params.providerResource === null
			? isNull(execution.providerResource)
			: eq(execution.providerResource, params.providerResource),
		params.gatewayProviderId
			? like(execution.requestModel, `${params.gatewayProviderId}/%`)
			: undefined,
	);
}

/**
 * Estimated US dollars the organization's own provider key spent since a
 * time: the priced call costs of executions the organization paid itself
 * (external settlement) on that provider account. Calls land here when cost
 * ingestion reads their AI Gateway log, about every 15 minutes; calls to the
 * organization's own gateway and a Workers AI key's calls land when the
 * sending Worker reports their usage. Direct Bedrock calls are recorded
 * using the runner's settlement or the CloudWatch residual after gateway
 * calls have been subtracted.
 */
export async function sumProviderKeySpend(
	db: DbClient,
	params: ProviderKeySpendParams,
): Promise<{ costUsd: number; calls: number }> {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	const [row] = await db
		.select({
			costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
			calls: sql<number | string>`COUNT(${cost.id})`,
		})
		.from(cost)
		.innerJoin(execution, eq(execution.id, cost.executionId))
		.where(keyCallsWhere(cost, execution, params, params.since));
	// Direct runners and relayed own gateways have no provider execution.
	const runnerGateway = eq(cost.gatewayId, OWN_KEY_ATTEMPT_GATEWAY_ID);
	const directGateways =
		params.provider === "aws-bedrock" && !params.gatewayProviderId
			? or(runnerGateway, eq(cost.gatewayId, BEDROCK_METER_GATEWAY_ID))
			: runnerGateway;
	const [direct] =
		params.providerResource !== null || params.gatewayProviderId
			? await db
					.select({
						costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
						calls: sql<number | string | null>`SUM(${cost.sessionCount})`,
					})
					.from(cost)
					.where(
						and(
							eq(cost.orgId, params.organizationId),
							gte(cost.snapshotAt, params.since),
							directGateways,
							eq(cost.provider, params.provider),
							params.gatewayProviderId
								? like(cost.model, `${params.gatewayProviderId}/%`)
								: eq(cost.providerResource, params.providerResource!),
						),
					)
			: [];
	return {
		costUsd:
			(Number(row?.costUsd ?? 0) || 0) + (Number(direct?.costUsd ?? 0) || 0),
		calls: (Number(row?.calls ?? 0) || 0) + (Number(direct?.calls ?? 0) || 0),
	};
}

/** First instant of the current UTC month: monthly spend limits reset then. */
export function providerKeySpendMonthStart(now = new Date()) {
	return new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	).toISOString();
}

const LAST_CALL_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * When the provider key last had a call succeed and last had one fail, from
 * the same call ledger as the spend, over the last 30 days. The ledger keeps no error text, so a
 * failure is its time and the model asked for. Null when no call is recorded.
 */
export async function lastProviderKeyCalls(
	db: DbClient,
	params: Omit<ProviderKeySpendParams, "since">,
): Promise<{
	lastSuccessAt: string | null;
	lastErrorAt: string | null;
	lastErrorModel: string | null;
}> {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	// Bounded to recent calls so the read stays a range scan of the org index.
	const since = new Date(Date.now() - LAST_CALL_LOOKBACK_MS).toISOString();
	const where = keyCallsWhere(cost, execution, { ...params, since }, since);
	const [success] = await db
		.select({ at: sql<string | null>`MAX(${cost.snapshotAt})` })
		.from(cost)
		.innerJoin(execution, eq(execution.id, cost.executionId))
		.where(and(where, eq(cost.success, true)));
	const [failure] = await db
		.select({ at: cost.snapshotAt, model: cost.model })
		.from(cost)
		.innerJoin(execution, eq(execution.id, cost.executionId))
		.where(and(where, eq(cost.success, false)))
		.orderBy(desc(cost.snapshotAt))
		.limit(1);
	return {
		lastSuccessAt: success?.at ?? null,
		lastErrorAt: failure?.at ?? null,
		lastErrorModel: failure?.model ?? null,
	};
}
