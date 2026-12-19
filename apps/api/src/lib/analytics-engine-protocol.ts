import {
	MCP_ANALYTICS_BLOB,
	MCP_ANALYTICS_DOUBLE,
} from "@tedix/api-contract/schemas/mcp-analytics-fields";
import {
	escapeSql,
	normalizeAEDatetime,
	queryAE,
	toAEDatetime,
} from "./analytics-engine-query";

export interface ExternalAgentValidationSlo {
	from: string;
	to: string;
	status: "healthy" | "degraded" | "no_data";
	configured: boolean;
	hasData: boolean;
	latestValidationAt: string | null;
	freshnessLagMs: number | null;
	totalValidations: number;
	successfulValidations: number;
	inactiveValidations: number;
	unavailableValidations: number;
	availabilityPercent: number;
	avgLatencyMs: number;
}

/** Query the org-scoped external-agent validation health signal. */
export async function getExternalAgentValidationSloFromAE(
	env: CloudflareEnv,
	organizationId: string,
	from: string,
	to: string,
): Promise<ExternalAgentValidationSlo> {
	const result = await queryAE<{
		totalValidations: number;
		successfulValidations: number;
		inactiveValidations: number;
		unavailableValidations: number;
		avgLatencyMs: number;
		latestValidationAt: string;
	}>(
		env,
		`SELECT
			SUM(_sample_interval) AS totalValidations,
			SUM(IF(${MCP_ANALYTICS_DOUBLE.success} = 1, _sample_interval, 0)) AS successfulValidations,
			SUM(IF(${MCP_ANALYTICS_BLOB.errorCode} = 'inactive', _sample_interval, 0)) AS inactiveValidations,
			SUM(IF(${MCP_ANALYTICS_BLOB.errorCode} = 'validation_unavailable', _sample_interval, 0)) AS unavailableValidations,
			SUM(_sample_interval * ${MCP_ANALYTICS_DOUBLE.durationMs}) / SUM(_sample_interval) AS avgLatencyMs,
			MAX(timestamp) AS latestValidationAt
		FROM ${env.ANALYTICS_ENGINE_DATASET}
		WHERE ${MCP_ANALYTICS_BLOB.eventType} = 'auth_validation'
			AND ${MCP_ANALYTICS_BLOB.organizationId} = '${escapeSql(organizationId)}'
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')`,
	);
	const row = result.data[0];
	const total = Number(row?.totalValidations) || 0;
	const unavailable = Number(row?.unavailableValidations) || 0;
	const latestValidationAt = normalizeAEDatetime(row?.latestValidationAt);
	return {
		from,
		to,
		status: total === 0 ? "no_data" : unavailable > 0 ? "degraded" : "healthy",
		configured: true,
		hasData: total > 0,
		latestValidationAt,
		freshnessLagMs:
			latestValidationAt === null
				? null
				: Math.max(0, Date.parse(to) - Date.parse(latestValidationAt)),
		totalValidations: Math.round(total),
		successfulValidations: Math.round(Number(row?.successfulValidations) || 0),
		inactiveValidations: Math.round(Number(row?.inactiveValidations) || 0),
		unavailableValidations: Math.round(unavailable),
		availabilityPercent:
			total > 0 ? Math.round(((total - unavailable) / total) * 1000) / 10 : 0,
		avgLatencyMs: Math.round(Number(row?.avgLatencyMs) || 0),
	};
}
