import { and, eq, gte, isNull, like, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedis";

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

/**
 * Estimated US dollars the organization's own provider key spent since a
 * time: the priced call costs of executions the organization paid itself
 * (external settlement) on that provider account. Calls land here when cost
 * ingestion reads their AI Gateway log, about every 15 minutes; calls to the
 * organization's own gateway and a Workers AI key's calls land when the
 * sending Worker reports their usage.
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
		.where(
			and(
				eq(cost.orgId, params.organizationId),
				gte(cost.snapshotAt, params.since),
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
			),
		);
	return {
		costUsd: Number(row?.costUsd ?? 0) || 0,
		calls: Number(row?.calls ?? 0) || 0,
	};
}

/** First instant of the current UTC month: monthly spend limits reset then. */
export function providerKeySpendMonthStart(now = new Date()) {
	return new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	).toISOString();
}
