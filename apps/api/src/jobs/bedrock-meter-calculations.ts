import { BEDROCK_METER_GATEWAY_ID } from "@tedix/db/queries/billing/bedrock-usage";
import {
	emptyBucketUsage,
	type BedrockBucketUsage,
} from "../lib/aws-bedrock-usage";

export const BEDROCK_METER_PERIOD_SECONDS = 900;
export const BEDROCK_METER_PERIOD_MS = BEDROCK_METER_PERIOD_SECONDS * 1000;

export function floorToPeriod(ms: number): number {
	return Math.floor(ms / BEDROCK_METER_PERIOD_MS) * BEDROCK_METER_PERIOD_MS;
}

export function bedrockMeterLogId(input: {
	accountId: string;
	region: string;
	modelId: string;
	bucket: string;
}) {
	return `${BEDROCK_METER_GATEWAY_ID}:${input.accountId}:${input.region}:${input.modelId}:${input.bucket}`;
}

export function bedrockUsageBucketKey(modelId: string, bucket: string) {
	return `${modelId}\n${bucket}`;
}

type GatewayUsageRow = Omit<BedrockBucketUsage, "invocations"> & {
	model: string;
	snapshotAt: string;
};

export function aggregateGatewayUsage(rows: readonly GatewayUsageRow[]) {
	const gatewayUsage = new Map<string, BedrockBucketUsage>();
	for (const row of rows) {
		const bucketMs = floorToPeriod(Date.parse(row.snapshotAt));
		if (!Number.isFinite(bucketMs)) continue;
		const key = bedrockUsageBucketKey(
			row.model,
			new Date(bucketMs).toISOString(),
		);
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
	return gatewayUsage;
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

export function hasTokens(usage: BedrockBucketUsage) {
	return (
		usage.inputTokens +
			usage.outputTokens +
			usage.cacheReadTokens +
			usage.cacheWriteTokens >
		0
	);
}

export function toLedgerTokenUsage(usage: BedrockBucketUsage) {
	return {
		inputTokens:
			usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens,
		cacheWriteTokens: usage.cacheWriteTokens,
	};
}
