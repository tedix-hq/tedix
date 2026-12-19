import { getCorrelatedToolWheres } from "./analytics-engine-app-scope";
import {
	buildAppEventWheres,
	buildAppSummaryCallerTypesSql,
	buildAppSummaryEventsSql,
	buildAppSummaryUsersSql,
	buildAppTimeSeriesSql,
	MCP_EVENT,
} from "./analytics-engine-app-sql";
import { queryAE } from "./analytics-engine-query";

const MCP_CALLER_AUTH_TYPES = new Set([
	"anonymous",
	"apiKey",
	"m2m",
	"oauth",
	"service",
	"tedi",
	"user",
]);

const UUID_LIKE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getAppSummaryRows(
	env: CloudflareEnv,
	dataset: string,
	appId: string,
	from: string,
	to: string,
): Promise<{
	eventRows: Array<{
		eventType: string;
		successValue: number;
		totalEvents: number;
		durationSum: number;
	}>;
	callerTypes: Set<string>;
	userIds: Set<string>;
}> {
	const correlatedToolWheres = await getCorrelatedToolWheres(
		env,
		appId,
		from,
		to,
	);
	const eventWheres = buildAppEventWheres(
		appId,
		from,
		to,
		correlatedToolWheres,
	);

	const [eventResults, callerTypeResults, userResults] = await Promise.all([
		Promise.all(
			eventWheres.map((where) =>
				queryAE<{
					eventType: string;
					successValue: number;
					totalEvents: number;
					durationSum: number;
				}>(env, buildAppSummaryEventsSql(dataset, where), "app_summary_events"),
			),
		),
		Promise.all(
			eventWheres.map((where) =>
				queryAE<{ callerType: string }>(
					env,
					buildAppSummaryCallerTypesSql(dataset, where),
					"app_summary_caller_types",
				),
			),
		),
		Promise.all(
			eventWheres.map((where) =>
				queryAE<{ userId: string }>(
					env,
					buildAppSummaryUsersSql(dataset, where),
					"app_summary_users",
				),
			),
		),
	]);

	return {
		eventRows: eventResults.flatMap((result) => result.data),
		callerTypes: new Set(
			callerTypeResults.flatMap((result) =>
				result.data
					.map((row) => normalizeCallerType(row.callerType))
					.filter((callerType) => callerType !== null),
			),
		),
		userIds: new Set(
			userResults.flatMap((result) =>
				result.data.map((row) => row.userId).filter(Boolean),
			),
		),
	};
}

function normalizeCallerType(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed || UUID_LIKE.test(trimmed)) return null;

	const normalized =
		trimmed === "api_key" || trimmed === "apikey" ? "apiKey" : trimmed;
	return MCP_CALLER_AUTH_TYPES.has(normalized) ? normalized : null;
}

/**
 * Get per-app summary metrics from AE.
 * Covers all event types (tool_call, prompt_get, code_exec).
 */
export async function getAppSummaryFromAE(
	env: CloudflareEnv,
	appId: string,
	from: string,
	to: string,
): Promise<{
	totalEvents: number;
	toolCalls: number;
	promptCalls: number;
	codeExecs: number;
	successRate: number;
	avgDurationMs: number;
	uniqueUsers: number;
	uniqueCallerTypes: string[];
}> {
	const dataset = env.ANALYTICS_ENGINE_DATASET;
	const { eventRows, callerTypes, userIds } = await getAppSummaryRows(
		env,
		dataset,
		appId,
		from,
		to,
	);

	let totalEvents = 0;
	let totalSuccess = 0;
	let toolCalls = 0;
	let promptCalls = 0;
	let codeExecs = 0;
	let weightedDurationSum = 0;

	for (const row of eventRows) {
		const events = Math.round(Number(row.totalEvents) || 0);
		const success = Number(row.successValue) === 1 ? events : 0;
		totalEvents += events;
		totalSuccess += success;
		weightedDurationSum += Number(row.durationSum) || 0;

		if (row.eventType === MCP_EVENT.toolCall) toolCalls += events;
		else if (row.eventType === MCP_EVENT.promptGet) promptCalls += events;
		else if (row.eventType === MCP_EVENT.codeExec) codeExecs += events;
	}

	return {
		totalEvents,
		toolCalls,
		promptCalls,
		codeExecs,
		successRate:
			totalEvents > 0
				? Math.round((totalSuccess / totalEvents) * 1000) / 10
				: 0,
		avgDurationMs:
			totalEvents > 0 ? Math.round(weightedDurationSum / totalEvents) : 0,
		uniqueUsers: userIds.size,
		uniqueCallerTypes: Array.from(callerTypes),
	};
}

/**
 * Get time-series event metrics for a specific app from AE.
 * Buckets events by hour or day, covering tool_call, prompt_get, and code_exec.
 */
export async function getAppTimeSeriesFromAE(
	env: CloudflareEnv,
	appId: string,
	from: string,
	to: string,
	granularity: "hour" | "day" = "day",
): Promise<
	Array<{
		bucket: string;
		totalEvents: number;
		successEvents: number;
		failedEvents: number;
		avgDurationMs: number;
	}>
> {
	const dataset = env.ANALYTICS_ENGINE_DATASET;
	const correlatedToolWheres = await getCorrelatedToolWheres(
		env,
		appId,
		from,
		to,
	);
	const eventWheres = buildAppEventWheres(
		appId,
		from,
		to,
		correlatedToolWheres,
	);

	type TimeSeriesRow = {
		bucket: string;
		successValue: number;
		totalEvents: number;
		durationSum: number;
	};

	const results = await Promise.all(
		eventWheres.map((where) =>
			queryAE<TimeSeriesRow>(
				env,
				buildAppTimeSeriesSql(dataset, where, granularity),
				"app_time_series",
			),
		),
	);

	const rows = results.flatMap((result) => result.data);
	const byBucket = new Map<
		string,
		{
			totalEvents: number;
			successEvents: number;
			failedEvents: number;
			durationSum: number;
		}
	>();

	for (const row of rows) {
		const bucketName = String(row.bucket);
		const events = Number(row.totalEvents) || 0;
		const bucket = byBucket.get(bucketName) ?? {
			totalEvents: 0,
			successEvents: 0,
			failedEvents: 0,
			durationSum: 0,
		};
		bucket.totalEvents += events;
		if (Number(row.successValue) === 1) bucket.successEvents += events;
		else bucket.failedEvents += events;
		bucket.durationSum += Number(row.durationSum) || 0;
		byBucket.set(bucketName, bucket);
	}

	return Array.from(byBucket.entries()).map(([bucket, row]) => ({
		bucket,
		totalEvents: Math.round(row.totalEvents),
		successEvents: Math.round(row.successEvents),
		failedEvents: Math.round(row.failedEvents),
		avgDurationMs:
			row.totalEvents > 0 ? Math.round(row.durationSum / row.totalEvents) : 0,
	}));
}
