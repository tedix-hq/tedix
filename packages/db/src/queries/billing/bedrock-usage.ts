import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedi-usage";
import { getGatewayLogIngestionCursor } from "../gateway-log-ingestion";

/** Sentinel gateway of call-cost rows metered from CloudWatch, not AI Gateway logs. */
export const BEDROCK_METER_GATEWAY_ID = "aws-cloudwatch";

/**
 * Ingestion cursor key holding the time through which the meter has written
 * every bucket of one organization's AWS account.
 */
export function bedrockMeterCoverageId(
	organizationId: string,
	accountId: string,
) {
	return `${BEDROCK_METER_GATEWAY_ID}:${organizationId}:${accountId}`;
}

/**
 * An execution is authorized shortly before its call is sent. Reading this
 * much earlier keeps a call whose log falls in the window from being missed.
 */
const AUTHORIZED_BEFORE_SEND_MS = 60 * 60 * 1000;

function authorizedFrom(from: string) {
	return new Date(Date.parse(from) - AUTHORIZED_BEFORE_SEND_MS).toISOString();
}

/**
 * Token rows Tedix already recorded from AI Gateway logs for Bedrock Converse
 * calls in one AWS account. CloudWatch's `AWS/Bedrock` totals include these
 * calls too, so the meter subtracts them. Messages API calls publish to
 * `AWS/BedrockMantle` instead and are not returned.
 */
export async function listGatewayBedrockConverseUsage(
	db: DbClient,
	params: { accountId: string; region: string; from: string; to: string },
) {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	return db
		.select({
			model: cost.model,
			snapshotAt: cost.snapshotAt,
			inputTokens: cost.inputTokens,
			outputTokens: cost.outputTokens,
			cacheReadTokens: cost.cacheReadTokens,
			cacheWriteTokens: cost.cacheWriteTokens,
		})
		.from(execution)
		.innerJoin(cost, eq(cost.executionId, execution.id))
		.where(
			and(
				gte(execution.authorizedAt, authorizedFrom(params.from)),
				lt(execution.authorizedAt, params.to),
				eq(execution.provider, "aws-bedrock"),
				eq(execution.apiKind, "bedrock-converse"),
				eq(execution.providerResource, params.accountId),
				eq(
					execution.providerOrigin,
					`https://bedrock-runtime.${params.region}.amazonaws.com`,
				),
				eq(cost.provider, "aws-bedrock"),
				gte(cost.snapshotAt, params.from),
				lt(cost.snapshotAt, params.to),
			),
		);
}

export interface BedrockAccountLedgerCost {
	costMicros: number;
	rows: number;
	unpricedRows: number;
	meteredCostMicros: number;
	gatewayCostMicros: number;
}

/**
 * Bedrock cost the ledger holds for one AWS account in a window: rows the
 * meter wrote from CloudWatch plus AI Gateway rows whose admitted execution
 * ran in that account, across every organization the account served.
 */
export async function sumBedrockAccountLedgerCost(
	db: DbClient,
	params: {
		accountId: string;
		meteredOrganizationId: string;
		from: string;
		to: string;
	},
): Promise<BedrockAccountLedgerCost> {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	const totals = {
		costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`.as(
			"cost_usd",
		),
		rows: sql<number | string>`COUNT(${cost.id})`.as("row_count"),
		unpricedRows: sql<
			number | string
		>`SUM(CASE WHEN ${cost.estimatedCostUsd} IS NULL THEN 1 ELSE 0 END)`.as(
			"unpriced_rows",
		),
	};
	const [[metered], [gateway]] = await Promise.all([
		db
			.select(totals)
			.from(cost)
			.where(
				and(
					eq(cost.orgId, params.meteredOrganizationId),
					gte(cost.snapshotAt, params.from),
					lt(cost.snapshotAt, params.to),
					eq(cost.gatewayId, BEDROCK_METER_GATEWAY_ID),
					eq(cost.providerResource, params.accountId),
				),
			),
		db
			.select(totals)
			.from(execution)
			.innerJoin(cost, eq(cost.executionId, execution.id))
			.where(
				and(
					gte(execution.authorizedAt, authorizedFrom(params.from)),
					lt(execution.authorizedAt, params.to),
					eq(execution.provider, "aws-bedrock"),
					eq(execution.providerResource, params.accountId),
					eq(cost.provider, "aws-bedrock"),
					gte(cost.snapshotAt, params.from),
					lt(cost.snapshotAt, params.to),
				),
			),
	]);
	const micros = (value: number | string | null | undefined) =>
		Math.round((Number(value ?? 0) || 0) * 1_000_000);
	const meteredCostMicros = micros(metered?.costUsd);
	const gatewayCostMicros = micros(gateway?.costUsd);
	return {
		costMicros: meteredCostMicros + gatewayCostMicros,
		rows: Number(metered?.rows ?? 0) + Number(gateway?.rows ?? 0),
		unpricedRows:
			Number(metered?.unpricedRows ?? 0) + Number(gateway?.unpricedRows ?? 0),
		meteredCostMicros,
		gatewayCostMicros,
	};
}

/**
 * Bedrock spend in one AWS account since `since`, as far as the meter has
 * covered it: CloudWatch rows plus AI Gateway calls, so runner Attempts and
 * interactive chats are each counted once. Null until the meter has covered
 * the account for this organization.
 */
export async function readBedrockMeterSpend(
	db: DbClient,
	params: {
		organizationId: string;
		accountId: string;
		since: string;
		windowStart: string;
	},
) {
	const cursor = await getGatewayLogIngestionCursor(
		db,
		bedrockMeterCoverageId(params.organizationId, params.accountId),
	);
	if (!cursor) return null;
	const coveredThrough = cursor.lastLogCreatedAt;
	const sum = (from: string) =>
		from < coveredThrough
			? sumBedrockAccountLedgerCost(db, {
					accountId: params.accountId,
					meteredOrganizationId: params.organizationId,
					from,
					to: coveredThrough,
				})
			: null;
	const windowFrom =
		params.windowStart > params.since ? params.windowStart : params.since;
	const sinceCost = await sum(params.since);
	const windowCost =
		windowFrom === params.since ? sinceCost : await sum(windowFrom);
	return {
		coveredThrough,
		sinceUsd: (sinceCost?.costMicros ?? 0) / 1_000_000,
		inWindowUsd: (windowCost?.costMicros ?? 0) / 1_000_000,
		unpricedRows: sinceCost?.unpricedRows ?? 0,
	};
}
