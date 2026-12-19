import {
	buildCodeExecutionIdsSql,
	buildCorrelatedToolWheres,
} from "./analytics-engine-app-sql";
import { queryAE } from "./analytics-engine-query";

export async function getCorrelatedToolWheres(
	env: CloudflareEnv,
	appId: string,
	from: string,
	to: string,
): Promise<string[]> {
	const result = await queryAE<{ executionId: string }>(
		env,
		buildCodeExecutionIdsSql(env.ANALYTICS_ENGINE_DATASET, appId, from, to),
		"code_execution_ids",
	);

	const executionIds = Array.from(
		new Set(
			result.data
				.map((row) => row.executionId)
				.filter(
					(executionId) => typeof executionId === "string" && executionId,
				),
		),
	);
	return buildCorrelatedToolWheres(executionIds, from, to);
}
