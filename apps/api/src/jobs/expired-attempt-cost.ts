import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	listUnpricedExpiredAttempts,
	recordExpiredAttemptCost,
} from "@tedix/db/queries/work-items/expired-attempt-cost";
import { createContext } from "../rpc/context";
import { attemptRunnerMetrics } from "../services/attempt-runner-metrics";

const LOOKBACK_MS = 6 * 60 * 60_000;

/**
 * Settlement prices an Attempt's token usage; an Attempt that expires keeps
 * only its last runner sample. Price those samples from the same stored
 * routing and telemetry, so expired runs do not show as cost unknown.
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
	const context = createContext(
		new Request("https://api.internal/expired-attempt-cost"),
		env,
	);
	let priced = 0;
	for (const row of rows) {
		const metadata = (row.metadata ?? {}) as Record<string, JsonValue>;
		const sample = metadata.runnerMetrics;
		const usage =
			sample && typeof sample === "object" && !Array.isArray(sample)
				? sample.usage
				: undefined;
		const model =
			sample && typeof sample === "object" && !Array.isArray(sample)
				? sample.modelId
				: undefined;
		const metrics = await attemptRunnerMetrics(
			context,
			null,
			{
				...metadata,
				runnerTelemetry: {
					...(typeof model === "string" ? { model } : {}),
					...(metadata.runnerTelemetry &&
					typeof metadata.runnerTelemetry === "object" &&
					!Array.isArray(metadata.runnerTelemetry)
						? metadata.runnerTelemetry
						: {}),
					...(usage ? { usage } : {}),
				},
			},
			row.orgId,
		);
		await recordExpiredAttemptCost(db, {
			attemptId: row.id,
			orgId: row.orgId,
			costBasis: String(metrics.costBasis ?? "unknown"),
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
		});
		if (typeof metrics.estimatedCostUsd === "number") priced += 1;
	}
	return { observed: rows.length, priced };
}
