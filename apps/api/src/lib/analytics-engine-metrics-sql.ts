import {
	MCP_ANALYTICS_BLOB,
	MCP_ANALYTICS_DOUBLE,
} from "@tedix/api-contract/schemas/mcp-analytics-fields";
import { MCP_EVENT } from "./analytics-engine-app-sql";
import { escapeSql, toAEDatetime } from "./analytics-engine-query";

export function buildScopedToolCallWhere(
	scope: "organizationId" | "userId",
	id: string,
	from: string,
	to: string,
): string {
	return `${MCP_ANALYTICS_BLOB.eventType} = '${MCP_EVENT.toolCall}'
		AND ${MCP_ANALYTICS_BLOB[scope]} = '${escapeSql(id)}'
		AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
		AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')`;
}

export function buildToolCallMetricsSql(
	dataset: string,
	where: string,
): string {
	return `SELECT
		SUM(_sample_interval) AS totalCalls,
		SUM(IF(${MCP_ANALYTICS_DOUBLE.success} = 1, _sample_interval, 0)) AS successCalls,
		SUM(IF(${MCP_ANALYTICS_DOUBLE.success} = 0, _sample_interval, 0)) AS failedCalls,
		COUNT(DISTINCT ${MCP_ANALYTICS_BLOB.sessionId}) AS uniqueSessions
	FROM ${dataset}
	WHERE ${where}`;
}

export function buildUserToolCallMetricsSql(
	dataset: string,
	userId: string,
	from: string,
	to: string,
): string {
	return `SELECT
		SUM(_sample_interval) AS totalCalls,
		SUM(IF(${MCP_ANALYTICS_DOUBLE.success} = 0, _sample_interval, 0)) AS failedCalls
	FROM ${dataset}
	WHERE ${buildScopedToolCallWhere("userId", userId, from, to)}`;
}

export function buildToolBreakdownSql(dataset: string, where: string): string {
	return `SELECT
		${MCP_ANALYTICS_BLOB.toolName} AS toolName,
		${MCP_ANALYTICS_DOUBLE.success} AS successValue,
		SUM(_sample_interval) AS calls,
		SUM(_sample_interval * ${MCP_ANALYTICS_DOUBLE.durationMs}) AS durationSum,
		MAX(${MCP_ANALYTICS_DOUBLE.durationMs}) AS maxDuration,
		SUM(_sample_interval * ${MCP_ANALYTICS_DOUBLE.toolInputSize}) AS inputSizeSum,
		SUM(_sample_interval * ${MCP_ANALYTICS_DOUBLE.toolOutputSize}) AS outputSizeSum
	FROM ${dataset}
	WHERE ${where}
		AND ${MCP_ANALYTICS_BLOB.toolName} != ''
	GROUP BY ${MCP_ANALYTICS_BLOB.toolName}, ${MCP_ANALYTICS_DOUBLE.success}`;
}
