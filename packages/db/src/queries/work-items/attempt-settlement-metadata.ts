import { workAttempts } from "../../schema-pg/tables/work";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	WorkAttemptRepositorySchema,
	type WorkAttemptRepositoryLifecycle,
} from "@tedix/api-contract/schemas/work-attempts";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
} from "../../schema/work-attempts";
import { WorkFactoryError } from "./factory-state";

export function workAttemptCallerMetadata(
	metadata?: Record<string, JsonValue>,
): Record<string, JsonValue> {
	const {
		taskContract: _reservedTaskContract,
		closedWorkVersion: _reservedClosedWorkVersion,
		supersededByWorkVersion: _reservedSupersededByWorkVersion,
		answerForEarlierTaskText: _reservedAnswerForEarlierTaskText,
		repositoryCandidate: _reservedCandidate,
		repositoryCandidatePublication: _reservedPublication,
		cloudPushHandoff: _reservedCloudHandoff,
		...callerMetadata
	} = metadata ?? {};
	return callerMetadata;
}

/** Preserve admission provenance while accepting bounded settlement receipts. */
export function buildWorkAttemptSettlementMetadata(params: {
	priorMetadata: Record<string, JsonValue>;
	metadata?: Record<string, JsonValue>;
	repositoryLifecycle?: WorkAttemptRepositoryLifecycle;
	attemptId: string;
	workItemId: string;
}): Record<string, JsonValue> {
	const {
		repository: _ignoredRepository,
		repositoryLifecycle: _ignoredLifecycle,
		expectedCostUsd: _ignoredExpectedCostUsd,
		expectedCostSource: _ignoredExpectedCostSource,
		...callerMetadata
	} = workAttemptCallerMetadata(params.metadata);
	if (params.repositoryLifecycle) {
		const repository = WorkAttemptRepositorySchema.safeParse(
			params.priorMetadata.repository,
		);
		if (
			!repository.success ||
			repository.data.status !== "ready" ||
			repository.data.attemptId !== params.attemptId ||
			repository.data.workItemId !== params.workItemId
		) {
			throw new WorkFactoryError(
				"NOT_READY",
				"Repository lifecycle receipt requires this Attempt's ready Artifacts repository",
			);
		}
	}
	return {
		...params.priorMetadata,
		...callerMetadata,
		...(params.priorMetadata.lane === true ? { lane: true } : {}),
		...(params.repositoryLifecycle
			? { repositoryLifecycle: params.repositoryLifecycle }
			: {}),
	} as Record<string, JsonValue>;
}

/** Add normalized runner metrics to the metadata and resolve closeout costs. */
export async function applySettlementRunnerMetrics(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		outcome: WorkAttemptOutcome;
		costMicros?: number;
	},
	prior: WorkAttempt,
	settledAt: string,
	settlementMetadata: Record<string, JsonValue>,
) {
	const [history] = await db
		.select({
			firstAdmittedAt: sql<string>`min(${workAttempts.startedAt})`,
			admissionCount: sql<number>`count(*)`,
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
			),
		);
	const suppliedMetrics =
		settlementMetadata.runnerMetrics &&
		typeof settlementMetadata.runnerMetrics === "object" &&
		!Array.isArray(settlementMetadata.runnerMetrics)
			? settlementMetadata.runnerMetrics
			: {};
	const rawTelemetry =
		settlementMetadata.runnerTelemetry &&
		typeof settlementMetadata.runnerTelemetry === "object" &&
		!Array.isArray(settlementMetadata.runnerTelemetry)
			? settlementMetadata.runnerTelemetry
			: {};
	// Expired closeout can arrive without terminal telemetry. Keep the last
	// sample admitted under the live lease in that case.
	const lastSample =
		params.outcome === "expired" &&
		prior.metadata.runnerMetrics &&
		typeof prior.metadata.runnerMetrics === "object" &&
		!Array.isArray(prior.metadata.runnerMetrics)
			? prior.metadata.runnerMetrics
			: null;
	const resolvedUsage =
		suppliedMetrics.usage ??
		settlementMetadata.usage ??
		rawTelemetry.usage ??
		lastSample?.usage ??
		null;
	const usageRecord =
		resolvedUsage &&
		typeof resolvedUsage === "object" &&
		!Array.isArray(resolvedUsage)
			? resolvedUsage
			: null;
	const sampleCacheWrite = Array.isArray(rawTelemetry.usageSamples)
		? rawTelemetry.usageSamples.reduce<number>(
				(sum, sample) =>
					sum +
					(sample &&
					typeof sample === "object" &&
					!Array.isArray(sample) &&
					typeof sample.cacheWrite === "number" &&
					Number.isFinite(sample.cacheWrite) &&
					sample.cacheWrite >= 0
						? Math.trunc(sample.cacheWrite)
						: 0),
				0,
			)
		: null;
	const resolvedTools =
		suppliedMetrics.tools &&
		typeof suppliedMetrics.tools === "object" &&
		!Array.isArray(suppliedMetrics.tools)
			? suppliedMetrics.tools
			: rawTelemetry.tools &&
				  typeof rawTelemetry.tools === "object" &&
				  !Array.isArray(rawTelemetry.tools)
				? rawTelemetry.tools
				: null;
	const routing =
		settlementMetadata.routing &&
		typeof settlementMetadata.routing === "object" &&
		!Array.isArray(settlementMetadata.routing)
			? settlementMetadata.routing
			: {};
	const resolvedHarness =
		typeof suppliedMetrics.harness === "string" && suppliedMetrics.harness
			? suppliedMetrics.harness
			: typeof rawTelemetry.executor === "string" && rawTelemetry.executor
				? rawTelemetry.executor
				: typeof routing.executor === "string" && routing.executor
					? routing.executor
					: null;
	const resolvedTool =
		typeof routing.executor === "string" && routing.executor
			? routing.executor
			: typeof rawTelemetry.executor === "string" && rawTelemetry.executor
				? rawTelemetry.executor
				: (resolvedHarness ?? prior.executorType);
	settlementMetadata.runnerMetrics = {
		harness: resolvedHarness,
		tool: resolvedTool,
		modelVersion: null,
		effort: null,
		estimatedCostUsd: null,
		costBasis: "unknown",
		changes: null,
		...suppliedMetrics,
		modelId: suppliedMetrics.modelId ?? lastSample?.modelId ?? null,
		usage: resolvedUsage,
		tokensIn:
			typeof suppliedMetrics.tokensIn === "number"
				? suppliedMetrics.tokensIn
				: typeof usageRecord?.input === "number"
					? usageRecord.input
					: null,
		tokensOut:
			typeof suppliedMetrics.tokensOut === "number"
				? suppliedMetrics.tokensOut
				: typeof usageRecord?.output === "number"
					? usageRecord.output
					: null,
		cachedTokens:
			typeof suppliedMetrics.cachedTokens === "number"
				? suppliedMetrics.cachedTokens
				: typeof usageRecord?.cached === "number"
					? usageRecord.cached
					: null,
		reasoningTokens:
			typeof suppliedMetrics.reasoningTokens === "number"
				? suppliedMetrics.reasoningTokens
				: typeof usageRecord?.reasoning === "number"
					? usageRecord.reasoning
					: null,
		cacheWriteTokens:
			typeof suppliedMetrics.cacheWriteTokens === "number"
				? suppliedMetrics.cacheWriteTokens
				: typeof usageRecord?.cacheWrite === "number"
					? usageRecord.cacheWrite
					: (sampleCacheWrite ?? (usageRecord ? 0 : null)),
		tools: resolvedTools,
		executorType: prior.executorType,
		executorId: prior.executorId,
		firstAdmittedAt: history!.firstAdmittedAt,
		admissionCount: Number(history!.admissionCount),
		wallTimeMs: Math.max(
			0,
			Date.parse(settledAt) - Date.parse(history!.firstAdmittedAt),
		),
	};
	const estimatedCostUsd = settlementMetadata.runnerMetrics.estimatedCostUsd;
	const runnerCostMicros = settlementMetadata.runnerCostMicros;
	const resolvedCostMicros =
		params.costMicros !== undefined && params.costMicros !== null
			? Math.max(0, Math.round(params.costMicros))
			: typeof estimatedCostUsd === "number" &&
				  Number.isFinite(estimatedCostUsd) &&
				  estimatedCostUsd >= 0
				? Math.round(estimatedCostUsd * 1_000_000)
				: typeof runnerCostMicros === "number" &&
					  Number.isFinite(runnerCostMicros) &&
					  runnerCostMicros >= 0
					? Math.round(runnerCostMicros)
					: undefined;
	const { costBasis } = settlementMetadata.runnerMetrics;
	const actualCostMicros =
		costBasis === "subscription_share" || costBasis === "metered_rate"
			? typeof runnerCostMicros === "number" &&
				Number.isSafeInteger(runnerCostMicros) &&
				runnerCostMicros >= 0
				? runnerCostMicros
				: (resolvedCostMicros ?? null)
			: null;
	const expectedCostUsd = prior.metadata.expectedCostUsd;
	settlementMetadata.actualCostMicros = actualCostMicros;
	settlementMetadata.costVariance =
		actualCostMicros !== null &&
		typeof expectedCostUsd === "number" &&
		expectedCostUsd > 0
			? actualCostMicros / (expectedCostUsd * 1_000_000)
			: null;
	if (params.costMicros !== undefined && params.costMicros !== null) {
		settlementMetadata.runnerMetrics.reportedCostUsd =
			params.costMicros / 1_000_000;
	}

	return { resolvedCostMicros, actualCostMicros };
}
