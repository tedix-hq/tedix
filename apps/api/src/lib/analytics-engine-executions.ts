import {
	buildExecutionDrilldownSql,
	buildRecentExecutionsSql,
	buildRecentExecutionToolCountsSql,
	MCP_EVENT,
} from "./analytics-engine-app-sql";
import { queryAE } from "./analytics-engine-query";

/**
 * Drill into a single Code Mode execution by executionId.
 * Returns the parent code_exec event + all inner tool_call events
 * correlated via blob11 (executionId).
 */
export async function getExecutionDrilldownFromAE(
	env: CloudflareEnv,
	executionId: string,
	organizationId?: string,
): Promise<{
	execution: {
		toolName: string;
		success: boolean;
		durationMs: number;
		timestamp: string;
		eventType: string;
		appSlug: string;
	} | null;
	toolCalls: Array<{
		toolName: string;
		success: boolean;
		durationMs: number;
		timestamp: string;
		eventType: string;
		appSlug: string;
	}>;
}> {
	const dataset = env.ANALYTICS_ENGINE_DATASET;

	const result = await queryAE<{
		toolName: string;
		success: number;
		durationMs: number;
		timestamp: string;
		eventType: string;
		appSlug: string;
	}>(
		env,
		buildExecutionDrilldownSql(dataset, executionId, organizationId),
		"execution_drilldown",
	);

	let execution: {
		toolName: string;
		success: boolean;
		durationMs: number;
		timestamp: string;
		eventType: string;
		appSlug: string;
	} | null = null;

	const toolCalls: Array<{
		toolName: string;
		success: boolean;
		durationMs: number;
		timestamp: string;
		eventType: string;
		appSlug: string;
	}> = [];

	for (const row of result.data) {
		const mapped = {
			toolName: row.toolName,
			success: Number(row.success) === 1,
			durationMs: Math.round(Number(row.durationMs) || 0),
			timestamp: String(row.timestamp),
			eventType: row.eventType,
			appSlug: row.appSlug,
		};

		if (row.eventType === MCP_EVENT.codeExec) {
			execution = mapped;
		} else {
			toolCalls.push(mapped);
		}
	}

	return { execution, toolCalls };
}

/**
 * Get recent code_exec events for an app from AE.
 * Returns individual execution rows with executionId for drill-down navigation.
 */
export async function getRecentExecutionsFromAE(
	env: CloudflareEnv,
	appId: string,
	from: string,
	to: string,
	limit = 20,
): Promise<
	Array<{
		executionId: string;
		success: boolean;
		durationMs: number;
		timestamp: string;
		toolCount: number;
	}>
> {
	const dataset = env.ANALYTICS_ENGINE_DATASET;

	const result = await queryAE<{
		executionId: string;
		success: number;
		durationMs: number;
		timestamp: string;
	}>(
		env,
		buildRecentExecutionsSql(dataset, appId, from, to, limit),
		"recent_executions",
	);

	if (result.data.length === 0) return [];

	const executionIds = result.data.map((row) => row.executionId);
	const toolCounts = await queryAE<{
		executionId: string;
		cnt: number;
	}>(
		env,
		buildRecentExecutionToolCountsSql(dataset, executionIds, from, to),
		"recent_execution_tool_counts",
	);

	const countMap = new Map(
		toolCounts.data.map((r) => [r.executionId, Math.round(Number(r.cnt) || 0)]),
	);

	return result.data.map((row) => ({
		executionId: row.executionId,
		success: Number(row.success) === 1,
		durationMs: Math.round(Number(row.durationMs) || 0),
		timestamp: String(row.timestamp),
		toolCount: countMap.get(row.executionId) ?? 0,
	}));
}
