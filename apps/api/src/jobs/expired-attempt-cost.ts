import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { RunnerSamplePricer } from "@tedix/db/queries/work-items/attempt-expiry-statements";
import {
	listUnpricedExpiredAttempts,
	recordExpiredAttemptCost,
} from "@tedix/db/queries/work-items/expired-attempt-cost";
import { createContext } from "../rpc/context";
import type { BaseContext } from "../rpc/orpc";
import { attemptRunnerMetrics } from "../services/attempt-runner-metrics";

const LOOKBACK_MS = 6 * 60 * 60_000;

function record(value: JsonValue | undefined): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: {};
}

function jobContext(env: CloudflareEnv): BaseContext {
	return createContext(
		new Request("https://api.internal/expired-attempt-cost"),
		env,
	);
}

/**
 * Settlement prices an Attempt's token usage; an Attempt that expires keeps
 * only its last runner sample. Price that sample from the same stored routing
 * and telemetry, and return it with costBasis, estimatedCostUsd and
 * rateVersionIds added.
 */
async function priceRunnerSample(
	context: BaseContext,
	attempt: { orgId: string; metadata: Record<string, JsonValue> },
): Promise<Record<string, JsonValue>> {
	const metadata = attempt.metadata;
	const sample = record(metadata.runnerMetrics);
	const metrics = await attemptRunnerMetrics(
		context,
		null,
		{
			...metadata,
			runnerTelemetry: {
				...(typeof sample.modelId === "string"
					? { model: sample.modelId }
					: {}),
				...record(metadata.runnerTelemetry),
				...(sample.usage ? { usage: sample.usage } : {}),
			},
		},
		attempt.orgId,
	);
	return {
		...sample,
		costBasis: String(metrics.costBasis ?? "unknown"),
		costReason: metrics.costReason ?? null,
		estimatedCostUsd:
			typeof metrics.estimatedCostUsd === "number"
				? metrics.estimatedCostUsd
				: null,
		rateVersionIds: Array.isArray(metrics.rateVersionIds)
			? metrics.rateVersionIds.filter(
					(id): id is string => typeof id === "string",
				)
			: [],
		costTypeSegments: metrics.costTypeSegments ?? null,
	};
}

/**
 * The lease sweep and the next admission price an elapsed Attempt's last
 * sample in its expiry statement, so the expired Attempt and its outcome row
 * carry the cost. A pricing failure leaves the sample unpriced; it never holds
 * the sweep or the admission back.
 */
export function expiryRunnerSamplePricer(
	env: CloudflareEnv,
	requestContext?: BaseContext,
): RunnerSamplePricer {
	let context = requestContext;
	return async (attempt) => {
		try {
			context ??= jobContext(env);
			return await priceRunnerSample(context, attempt);
		} catch (error) {
			console.warn("[expired-attempt-cost] pricing failed", {
				attemptId: attempt.id,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	};
}

/**
 * Retry pricing on the outcome row for Attempts that expired without a price.
 * A row that fails to price is recorded with costBasis "unknown", so it is
 * not read first again and starve the rows behind it.
 */
export async function priceExpiredAttempts(
	env: CloudflareEnv,
	scheduledTime: number,
): Promise<Record<string, number>> {
	const db = coreQueryDb(env);
	const rows = await listUnpricedExpiredAttempts(db, {
		since: new Date(scheduledTime - LOOKBACK_MS).toISOString(),
		until: new Date(scheduledTime).toISOString(),
		limit: 25,
	});
	if (!rows.length) return { observed: 0, priced: 0 };
	const context = jobContext(env);
	let priced = 0;
	for (const row of rows) {
		let metrics: Record<string, JsonValue>;
		try {
			metrics = await priceRunnerSample(context, {
				orgId: row.orgId,
				metadata: (row.metadata ?? {}) as Record<string, JsonValue>,
			});
		} catch (error) {
			console.warn("[expired-attempt-cost] pricing failed", {
				attemptId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
			metrics = {
				costBasis: "unknown",
				estimatedCostUsd: null,
				rateVersionIds: [],
				costTypeSegments: null,
			};
		}
		await recordExpiredAttemptCost(db, {
			attemptId: row.id,
			orgId: row.orgId,
			costBasis: String(metrics.costBasis),
			costReason: metrics.costReason ?? null,
			estimatedCostUsd:
				typeof metrics.estimatedCostUsd === "number"
					? metrics.estimatedCostUsd
					: null,
			rateVersionIds: metrics.rateVersionIds as string[],
			costTypeSegments: metrics.costTypeSegments ?? null,
		});
		if (typeof metrics.estimatedCostUsd === "number") priced += 1;
	}
	return { observed: rows.length, priced };
}
