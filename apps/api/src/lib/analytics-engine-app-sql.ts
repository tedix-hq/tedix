import {
	MCP_ANALYTICS_BLOB,
	MCP_ANALYTICS_DOUBLE,
} from "@tedix/api-contract/schemas/mcp-analytics-fields";
import { escapeSql, toAEDatetime } from "./analytics-engine-query";

export const MCP_EVENT = {
	codeExec: "code_exec",
	promptGet: "prompt_get",
	toolCall: "tool_call",
} as const;

const MCP_APP_EVENT_TYPES = [
	MCP_EVENT.toolCall,
	MCP_EVENT.promptGet,
	MCP_EVENT.codeExec,
] as const;

const MCP_APP_EVENT_TYPE_SQL = MCP_APP_EVENT_TYPES.map(
	(eventType) => `'${eventType}'`,
).join(", ");

export function buildDirectAppWhere(
	appId: string,
	from: string,
	to: string,
): string {
	return `${MCP_ANALYTICS_BLOB.appId} = '${escapeSql(appId)}'
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')`;
}

export function buildAppEventWheres(
	appId: string,
	from: string,
	to: string,
	correlatedToolWheres: string[],
): string[] {
	return [
		`${buildDirectAppWhere(appId, from, to)} AND ${MCP_ANALYTICS_BLOB.eventType} IN (${MCP_APP_EVENT_TYPE_SQL})`,
		...correlatedToolWheres.map(
			(where) =>
				`${where} AND ${MCP_ANALYTICS_BLOB.appId} != '${escapeSql(appId)}'`,
		),
	];
}

export function buildCorrelatedToolWheres(
	executionIds: string[],
	from: string,
	to: string,
): string[] {
	return chunkArray(executionIds, 80).map(
		(chunk) => `${MCP_ANALYTICS_BLOB.eventType} = '${MCP_EVENT.toolCall}'
			AND ${MCP_ANALYTICS_BLOB.executionId} IN (${chunk.map((id) => `'${escapeSql(id)}'`).join(",")})
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')`,
	);
}

function chunkArray<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let index = 0; index < items.length; index += size) {
		chunks.push(items.slice(index, index + size));
	}
	return chunks;
}

export function buildAppSummaryEventsSql(
	dataset: string,
	where: string,
): string {
	return `SELECT
			${MCP_ANALYTICS_BLOB.eventType} AS eventType,
			${MCP_ANALYTICS_DOUBLE.success} AS successValue,
			SUM(_sample_interval) AS totalEvents,
			SUM(_sample_interval * ${MCP_ANALYTICS_DOUBLE.durationMs}) AS durationSum
		FROM ${dataset}
		WHERE ${where}
		GROUP BY ${MCP_ANALYTICS_BLOB.eventType}, ${MCP_ANALYTICS_DOUBLE.success}`;
}

export function buildAppSummaryCallerTypesSql(
	dataset: string,
	where: string,
): string {
	return `SELECT ${MCP_ANALYTICS_BLOB.authType} AS callerType
		FROM ${dataset}
		WHERE ${where}
			AND ${MCP_ANALYTICS_BLOB.authType} != ''
		GROUP BY ${MCP_ANALYTICS_BLOB.authType}
		ORDER BY callerType`;
}

export function buildAppSummaryUsersSql(
	dataset: string,
	where: string,
): string {
	return `SELECT ${MCP_ANALYTICS_BLOB.userId} AS userId
		FROM ${dataset}
		WHERE ${where}
			AND ${MCP_ANALYTICS_BLOB.userId} != ''
		GROUP BY ${MCP_ANALYTICS_BLOB.userId}`;
}

export function buildExecutionDrilldownSql(
	dataset: string,
	executionId: string,
	organizationId?: string,
): string {
	return `SELECT
			${MCP_ANALYTICS_BLOB.toolName} AS toolName,
			${MCP_ANALYTICS_DOUBLE.success} AS success,
			${MCP_ANALYTICS_DOUBLE.durationMs} AS durationMs,
			timestamp,
			${MCP_ANALYTICS_BLOB.eventType} AS eventType,
			${MCP_ANALYTICS_BLOB.appSlug} AS appSlug
		FROM ${dataset}
		WHERE
			${MCP_ANALYTICS_BLOB.executionId} = '${escapeSql(executionId)}'
			AND ${MCP_ANALYTICS_BLOB.eventType} IN ('${MCP_EVENT.codeExec}', '${MCP_EVENT.toolCall}')
			${organizationId ? `AND ${MCP_ANALYTICS_BLOB.organizationId} = '${escapeSql(organizationId)}'` : ""}
		ORDER BY timestamp ASC`;
}

export function buildAppTimeSeriesSql(
	dataset: string,
	where: string,
	granularity: "hour" | "day",
): string {
	const bucketFn = granularity === "hour" ? "toStartOfHour" : "toStartOfDay";
	return `SELECT
			${bucketFn}(timestamp) AS bucket,
			${MCP_ANALYTICS_DOUBLE.success} AS successValue,
			SUM(_sample_interval) AS totalEvents,
			SUM(_sample_interval * ${MCP_ANALYTICS_DOUBLE.durationMs}) AS durationSum
		FROM ${dataset}
		WHERE ${where}
		GROUP BY bucket, ${MCP_ANALYTICS_DOUBLE.success}
		ORDER BY bucket ASC`;
}

export function buildRecentExecutionsSql(
	dataset: string,
	appId: string,
	from: string,
	to: string,
	limit: number,
): string {
	return `SELECT
			${MCP_ANALYTICS_BLOB.executionId} AS executionId,
			${MCP_ANALYTICS_DOUBLE.success} AS success,
			${MCP_ANALYTICS_DOUBLE.durationMs} AS durationMs,
			timestamp
		FROM ${dataset}
		WHERE
			${MCP_ANALYTICS_BLOB.eventType} = '${MCP_EVENT.codeExec}'
			AND ${MCP_ANALYTICS_BLOB.appId} = '${escapeSql(appId)}'
			AND ${MCP_ANALYTICS_BLOB.executionId} != ''
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')
		ORDER BY timestamp DESC
		LIMIT ${limit}`;
}

export function buildRecentExecutionToolCountsSql(
	dataset: string,
	executionIds: string[],
	from: string,
	to: string,
): string {
	return `SELECT
			${MCP_ANALYTICS_BLOB.executionId} AS executionId,
			COUNT() AS cnt
		FROM ${dataset}
		WHERE
			${MCP_ANALYTICS_BLOB.eventType} = '${MCP_EVENT.toolCall}'
			AND ${MCP_ANALYTICS_BLOB.executionId} IN (${executionIds.map((id) => `'${escapeSql(id)}'`).join(",")})
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')
		GROUP BY ${MCP_ANALYTICS_BLOB.executionId}`;
}

export function buildCodeExecutionIdsSql(
	dataset: string,
	appId: string,
	from: string,
	to: string,
): string {
	return `SELECT
			${MCP_ANALYTICS_BLOB.executionId} AS executionId,
			timestamp
		FROM ${dataset}
		WHERE
			${MCP_ANALYTICS_BLOB.eventType} = '${MCP_EVENT.codeExec}'
			AND ${MCP_ANALYTICS_BLOB.appId} = '${escapeSql(appId)}'
			AND ${MCP_ANALYTICS_BLOB.executionId} != ''
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')
		ORDER BY timestamp DESC
		LIMIT 1000`;
}
