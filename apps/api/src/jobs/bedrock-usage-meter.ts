/**
 * Bedrock usage meter: CloudWatch → `tedi_call_costs`, and a daily Cost
 * Explorer check → `billing_provider_reconciliations`.
 *
 * Some Bedrock calls never pass through the AI Gateway, for example OpenCode
 * on a runner machine calling AWS directly. Gateway cost ingestion cannot see
 * them. The system policy `bedrock-usage-meter` names those AWS accounts and
 * the organization that uses them. Every billing tick this job reads the
 * account's `AWS/Bedrock` token sums per model in 15-minute buckets, prices
 * them with the governed Bedrock rates, and writes one ledger row per model
 * and bucket.
 *
 * Boundaries:
 *  - Rows are cost evidence. They carry no execution or reservation, so they
 *    never charge Tedix credits; the account's own AWS bill pays the calls.
 *  - CloudWatch totals include Converse calls Tedix itself sent through the
 *    AI Gateway with the same account. Those already have ledger rows, so the
 *    meter subtracts them. It writes a bucket only after gateway ingestion has
 *    passed it; a quiet gateway delays the meter rather than double-counting.
 *    Messages API calls publish to `AWS/BedrockMantle` and are not metered.
 *  - Usage is per model, not per Work or Attempt: CloudWatch has no caller.
 *  - Once written, a bucket is final. CloudWatch normally publishes within a
 *    few minutes; the meter waits ten minutes after a bucket ends.
 *  - After every region of an account succeeds, the meter saves the horizon
 *    it covered. Provider credit pools read the ledger up to that time and
 *    runner Attempts after it, so each call counts once.
 */

import type { BedrockUsageMeterPolicy } from "@tedix/api-contract/schemas/bedrock-usage-meter";
import { bedrockDeploymentScope } from "@tedix/api-contract/schemas/bedrock-normalization";
import type { DbClient } from "@tedix/db/client";
import {
	BEDROCK_METER_GATEWAY_ID,
	bedrockMeterCoverageId,
	listGatewayBedrockConverseUsage,
	sumBedrockAccountLedgerCost,
} from "@tedix/db/queries/billing/bedrock-usage";
import { recordBillingProviderReconciliation } from "@tedix/db/queries/billing/health";
import {
	advanceGatewayLogIngestionCursor,
	getGatewayLogIngestionCursor,
} from "@tedix/db/queries/gateway-log-ingestion";
import {
	getExistingGatewayLogIds,
	insertCallCosts,
} from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import {
	createAwsBedrockUsageReader,
	emptyBucketUsage,
	type BedrockBucketUsage,
	type BedrockUsageReader,
} from "../lib/aws-bedrock-usage";
import {
	bedrockMeterCredentials,
	loadBedrockUsageMeterPolicy,
	type BedrockMeterCredentialsEnv,
} from "../lib/bedrock-meter-config";
import { estimateModelsDevCost } from "../services/models-dev-catalog";
import { createProviderUsagePricer } from "../services/provider-model-pricing";

export interface BedrockUsageMeterEnv
	extends FleetAuthorityEnv, BedrockMeterCredentialsEnv {
	AI_GATEWAY_LLM_ID?: string;
	/** Tedix's own Bedrock account; its rates price other accounts' calls. */
	AWS_BEDROCK_ACCOUNT_ID?: string;
}

export const BEDROCK_METER_PERIOD_SECONDS = 900;
const PERIOD_MS = BEDROCK_METER_PERIOD_SECONDS * 1000;
const CLOUDWATCH_SETTLE_MS = 10 * 60 * 1000;
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const BEDROCK_METER_SOURCE = "aws-cloudwatch:bedrock";

function readerFromEnv(env: BedrockUsageMeterEnv): BedrockUsageReader | null {
	const credentials = bedrockMeterCredentials(env);
	return credentials ? createAwsBedrockUsageReader(credentials) : null;
}

function floorToPeriod(ms: number): number {
	return Math.floor(ms / PERIOD_MS) * PERIOD_MS;
}

export function bedrockMeterLogId(input: {
	accountId: string;
	region: string;
	modelId: string;
	bucket: string;
}) {
	return `${BEDROCK_METER_GATEWAY_ID}:${input.accountId}:${input.region}:${input.modelId}:${input.bucket}`;
}

/** CloudWatch usage minus what the gateway already recorded, never below zero. */
export function subtractGatewayUsage(
	metered: BedrockBucketUsage,
	gateway: BedrockBucketUsage | undefined,
): BedrockBucketUsage {
	if (!gateway) return metered;
	const less = (a: number, b: number) => Math.max(0, a - b);
	return {
		inputTokens: less(metered.inputTokens, gateway.inputTokens),
		outputTokens: less(metered.outputTokens, gateway.outputTokens),
		cacheReadTokens: less(metered.cacheReadTokens, gateway.cacheReadTokens),
		cacheWriteTokens: less(metered.cacheWriteTokens, gateway.cacheWriteTokens),
		invocations: less(metered.invocations, gateway.invocations),
	};
}

function hasTokens(usage: BedrockBucketUsage) {
	return (
		usage.inputTokens +
			usage.outputTokens +
			usage.cacheReadTokens +
			usage.cacheWriteTokens >
		0
	);
}

/** Record that every bucket of the account before the horizon is written. */
async function recordMeterCoverage(
	db: DbClient,
	account: { organizationId: string; accountId: string },
	horizonMs: number,
	nowMs: number,
) {
	const gatewayId = bedrockMeterCoverageId(
		account.organizationId,
		account.accountId,
	);
	const previous = await getGatewayLogIngestionCursor(db, gatewayId);
	await advanceGatewayLogIngestionCursor(db, {
		gatewayId,
		lastLogCreatedAt: new Date(horizonMs).toISOString(),
		lastLogId: BEDROCK_METER_SOURCE,
		updatedAt: new Date(nowMs).toISOString(),
		expected: previous && {
			lastLogCreatedAt: previous.lastLogCreatedAt,
			lastLogId: previous.lastLogId,
		},
	});
}

export interface BedrockUsageMeterResult {
	status: "not_configured" | "missing_credentials" | "metered";
	horizon?: string;
	accounts: number;
	written: number;
	unpriced: number;
	failures: string[];
}

export async function runBedrockUsageMeter(
	db: DbClient,
	env: BedrockUsageMeterEnv,
	options: {
		now?: Date;
		reader?: BedrockUsageReader;
		policy?: BedrockUsageMeterPolicy | null;
	} = {},
): Promise<BedrockUsageMeterResult> {
	const policy =
		options.policy === undefined
			? await loadBedrockUsageMeterPolicy(db)
			: options.policy;
	if (!policy || policy.accounts.length === 0)
		return {
			status: "not_configured",
			accounts: 0,
			written: 0,
			unpriced: 0,
			failures: [],
		};
	const reader = options.reader ?? readerFromEnv(env);
	if (!reader)
		return {
			status: "missing_credentials",
			accounts: policy.accounts.length,
			written: 0,
			unpriced: 0,
			failures: [],
		};

	const nowMs = (options.now ?? new Date()).getTime();
	let horizonMs = nowMs - CLOUDWATCH_SETTLE_MS;
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	if (gatewayId) {
		const cursor = await getGatewayLogIngestionCursor(db, gatewayId);
		const ingestedThrough = cursor ? Date.parse(cursor.lastLogCreatedAt) : NaN;
		if (Number.isFinite(ingestedThrough))
			horizonMs = Math.min(horizonMs, ingestedThrough);
	}
	horizonMs = floorToPeriod(horizonMs);
	const fromMs = horizonMs - LOOKBACK_MS;
	const priceUsage = createProviderUsagePricer(env);
	const referenceAccount = env.AWS_BEDROCK_ACCOUNT_ID?.trim();
	let written = 0;
	let unpriced = 0;
	const failures: string[] = [];

	for (const account of policy.accounts) {
		let covered = true;
		for (const region of account.regions) {
			try {
				const modelIds = await reader.listModelIds(region);
				if (modelIds.length === 0) continue;
				const usage = await reader.readUsage({
					region,
					modelIds,
					start: new Date(fromMs),
					end: new Date(horizonMs),
					periodSeconds: BEDROCK_METER_PERIOD_SECONDS,
				});
				const candidates: {
					modelId: string;
					bucket: string;
					logId: string;
					usage: BedrockBucketUsage;
				}[] = [];
				for (const [modelId, buckets] of usage) {
					for (const [bucket, bucketUsage] of buckets) {
						const startMs = Date.parse(bucket);
						if (startMs < fromMs || startMs + PERIOD_MS > horizonMs) continue;
						if (!hasTokens(bucketUsage)) continue;
						candidates.push({
							modelId,
							bucket,
							logId: bedrockMeterLogId({
								accountId: account.accountId,
								region,
								modelId,
								bucket,
							}),
							usage: bucketUsage,
						});
					}
				}
				const existing = new Set(
					await getExistingGatewayLogIds(
						db,
						BEDROCK_METER_GATEWAY_ID,
						candidates.map((candidate) => candidate.logId),
					),
				);
				const pending = candidates.filter(
					(candidate) => !existing.has(candidate.logId),
				);
				if (pending.length === 0) continue;

				const firstMs = Math.min(
					...pending.map((candidate) => Date.parse(candidate.bucket)),
				);
				const lastMs = Math.max(
					...pending.map((candidate) => Date.parse(candidate.bucket)),
				);
				const gatewayRows = await listGatewayBedrockConverseUsage(db, {
					accountId: account.accountId,
					region,
					from: new Date(firstMs).toISOString(),
					to: new Date(lastMs + PERIOD_MS).toISOString(),
				});
				const gatewayUsage = new Map<string, BedrockBucketUsage>();
				for (const row of gatewayRows) {
					const bucketMs = floorToPeriod(Date.parse(row.snapshotAt));
					if (!Number.isFinite(bucketMs)) continue;
					const key = `${row.model}\n${new Date(bucketMs).toISOString()}`;
					const total = gatewayUsage.get(key) ?? emptyBucketUsage();
					// Ledger input includes cache reads and writes; CloudWatch's does not.
					total.inputTokens += Math.max(
						0,
						row.inputTokens - row.cacheReadTokens - row.cacheWriteTokens,
					);
					total.outputTokens += row.outputTokens;
					total.cacheReadTokens += row.cacheReadTokens;
					total.cacheWriteTokens += row.cacheWriteTokens;
					total.invocations += 1;
					gatewayUsage.set(key, total);
				}

				const rows: NewTediCallCost[] = [];
				for (const candidate of pending) {
					const metered = subtractGatewayUsage(
						candidate.usage,
						gatewayUsage.get(`${candidate.modelId}\n${candidate.bucket}`),
					);
					if (!hasTokens(metered)) continue;
					const tokenUsage = {
						inputTokens:
							metered.inputTokens +
							metered.cacheReadTokens +
							metered.cacheWriteTokens,
						outputTokens: metered.outputTokens,
						cacheReadTokens: metered.cacheReadTokens,
						cacheWriteTokens: metered.cacheWriteTokens,
					};
					const identity = {
						provider: "aws-bedrock",
						modelId: candidate.modelId,
						deploymentScope: bedrockDeploymentScope(
							account.accountId,
							region,
							candidate.modelId,
						),
						occurredAt: candidate.bucket,
					};
					let price = await priceUsage(identity, tokenUsage);
					// AWS list prices do not depend on the account.
					if (
						price.reason === "missing_rate" &&
						referenceAccount &&
						referenceAccount !== account.accountId
					)
						price = await priceUsage(
							{
								...identity,
								deploymentScope: bedrockDeploymentScope(
									referenceAccount,
									region,
									candidate.modelId,
								),
							},
							tokenUsage,
						);
					// No governed rate: the models.dev price of the model estimates it.
					let modelsDevEstimate = false;
					if (price.reason === "missing_rate") {
						const estimate = await estimateModelsDevCost(
							db,
							{
								providerOrigin: `https://bedrock-runtime.${region}.amazonaws.com`,
								modelId: candidate.modelId,
							},
							tokenUsage,
						).catch(() => null);
						if (estimate) {
							price = {
								costUsd: estimate.costUsd,
								costMicros: null,
								rateVersionId: estimate.rateVersionId,
								reason: null,
							};
							modelsDevEstimate = true;
						}
					}
					if (price.costUsd === null) unpriced++;
					rows.push({
						id: crypto.randomUUID(),
						orgId: account.organizationId,
						tediId: null,
						gatewayLogId: candidate.logId,
						gatewayId: BEDROCK_METER_GATEWAY_ID,
						snapshotAt: candidate.bucket,
						model: candidate.modelId,
						provider: "aws-bedrock",
						providerResource: account.accountId,
						deployment: region,
						sessionType: "kernel",
						source: BEDROCK_METER_SOURCE,
						inputTokens: tokenUsage.inputTokens,
						outputTokens: tokenUsage.outputTokens,
						cacheReadTokens: tokenUsage.cacheReadTokens,
						cacheWriteTokens: tokenUsage.cacheWriteTokens,
						totalTokens: tokenUsage.inputTokens + tokenUsage.outputTokens,
						estimatedCostUsd: price.costUsd,
						rateVersionId: price.rateVersionId,
						costBasis: price.costUsd === null ? "unknown" : "governed_estimate",
						costReason:
							price.costUsd === null
								? price.reason
								: modelsDevEstimate
									? "models_dev_estimate"
									: null,
						sessionCount: Math.max(1, metered.invocations),
						success: true,
						cached: false,
						dataQuality:
							price.costUsd === null ? "quarantined_no_pricing" : "ok",
					});
				}
				written += (await insertCallCosts(db, rows)).length;
			} catch (error) {
				covered = false;
				failures.push(
					`${account.accountId}/${region}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (covered) {
			try {
				await recordMeterCoverage(db, account, horizonMs, nowMs);
			} catch (error) {
				failures.push(
					`${account.accountId} coverage: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	return {
		status: "metered",
		horizon: new Date(horizonMs).toISOString(),
		accounts: policy.accounts.length,
		written,
		unpriced,
		failures,
	};
}

function utcDay(ms: number) {
	return new Date(ms).toISOString().slice(0, 10);
}

export interface BedrockCostReconciliationResult {
	status: "not_configured" | "missing_credentials" | "reconciled";
	days: number;
	failures: string[];
}

/**
 * Compare the ledger's Bedrock cost for each metered account with what AWS
 * billed it, per closed UTC day. Cost Explorer may still revise recent days,
 * so each run re-checks the last `days` days. Usage is compared before
 * credits: credits change who pays, not what the calls cost.
 */
export async function reconcileBedrockDailyCost(
	db: DbClient,
	env: BedrockUsageMeterEnv,
	options: {
		now?: Date;
		days?: number;
		reader?: BedrockUsageReader;
		policy?: BedrockUsageMeterPolicy | null;
	} = {},
): Promise<BedrockCostReconciliationResult> {
	const policy =
		options.policy === undefined
			? await loadBedrockUsageMeterPolicy(db)
			: options.policy;
	if (!policy || policy.accounts.length === 0)
		return { status: "not_configured", days: 0, failures: [] };
	const reader = options.reader ?? readerFromEnv(env);
	if (!reader) return { status: "missing_credentials", days: 0, failures: [] };

	const now = options.now ?? new Date();
	const todayMs = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate(),
	);
	const startMs = todayMs - (options.days ?? 2) * DAY_MS;
	const failures: string[] = [];
	let days = 0;
	// The credentials read their own account's bill; one account per key.
	for (const account of policy.accounts) {
		try {
			const billed = await reader.readDailyServiceCost({
				startDay: utcDay(startMs),
				endDay: utcDay(todayMs),
			});
			for (const day of billed) {
				const bedrockServices = Object.fromEntries(
					Object.entries(day.services).filter(([service]) =>
						/bedrock/i.test(service),
					),
				);
				const providerCostMicros = Object.values(bedrockServices).reduce(
					(sum, micros) => sum + Math.max(0, micros),
					0,
				);
				const periodStart = `${day.day}T00:00:00.000Z`;
				const periodEnd = new Date(
					Date.parse(periodStart) + DAY_MS,
				).toISOString();
				const ledger = await sumBedrockAccountLedgerCost(db, {
					accountId: account.accountId,
					meteredOrganizationId: account.organizationId,
					from: periodStart,
					to: periodEnd,
				});
				await recordBillingProviderReconciliation(db, {
					id: crypto.randomUUID(),
					provider: "aws-bedrock",
					providerResource: account.accountId,
					periodStart,
					periodEnd,
					providerCostMicros,
					ledgerCostMicrosOverride: ledger.costMicros,
					usageRowCountOverride: ledger.rows,
					evidenceRef: `aws-cost-explorer:${account.accountId}:${day.day}`,
					reconciledBy: "job:bedrock-usage-meter",
					metadata: {
						source: "aws-cost-explorer",
						estimated: day.estimated,
						services: bedrockServices,
						meteredCostMicros: ledger.meteredCostMicros,
						gatewayCostMicros: ledger.gatewayCostMicros,
						unpricedLedgerRows: ledger.unpricedRows,
					},
					now: now.toISOString(),
				});
				days++;
			}
		} catch (error) {
			failures.push(
				`${account.accountId}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return { status: "reconciled", days, failures };
}
