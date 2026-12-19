import type { WorkflowStep } from "cloudflare:workers";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	emptyBatchAggregate,
	mergeSyncBatchReport,
	remainingWriteBudget,
	splitIntoSyncBatches,
	syncBatchStepName,
	toBatchReport,
	TOOL_SCHEMA_SYNC_BATCH_SIZE,
	type ToolSchemaSyncBatchReport,
} from "./tool-schema-sync-batching";
import type { FrozenToolSchemaSyncPlan } from "./tool-schema-sync-plan-step";

export async function runToolSchemaSyncBatchSteps(
	step: WorkflowStep,
	env: CloudflareEnv,
	payload: ToolSchemaSyncInput,
	plan: FrozenToolSchemaSyncPlan,
	supersedingRelease: () => Promise<string | undefined>,
) {
	const mode = payload.mode ?? "schema";
	const batches = splitIntoSyncBatches(plan.keys, TOOL_SCHEMA_SYNC_BATCH_SIZE);
	let aggregate = emptyBatchAggregate({
		appId: plan.appId,
		mode,
		source: payload.source ?? "rpc",
		target: payload.target ?? "both",
		apply: payload.apply ?? true,
		batchCount: batches.length,
		batchSize: TOOL_SCHEMA_SYNC_BATCH_SIZE,
	});

	let supersededBy = plan.supersededBy;
	for (const [index, batch] of batches.entries()) {
		const limit = remainingWriteBudget(payload.limit, aggregate.planned);
		const reportJson = await step.do(
			syncBatchStepName(index, batch),
			{
				retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
				timeout: "5 minutes",
			},
			async () => {
				const newer = supersededBy ?? (await supersedingRelease());
				if (newer)
					return JSON.stringify(
						supersededBatchReport(batch, newer, mode, plan.toolIds),
					);
				const { runToolSchemaSync } =
					await import("../services/tool-schema-sync");
				const options: ToolSchemaSyncInput =
					mode === "projection"
						? {
								...payload,
								appId: plan.appId,
								mode,
								endpoints: batch,
								// Keep the plan-wide IDs: resolving collisions per batch
								// could let two endpoints overwrite the same row.
								toolIdOverrides: pickToolIds(plan.toolIds, batch),
								limit,
							}
						: { ...payload, appId: plan.appId, mode, toolIds: batch, limit };
				// Leave notification to the publication steps after all batches.
				const result = await runToolSchemaSync(coreDb(env), options);
				return JSON.stringify(toBatchReport(result));
			},
		);
		const report = JSON.parse(reportJson) as ToolSchemaSyncBatchReport;
		supersededBy ??= supersededReleaseOf(report);
		aggregate = mergeSyncBatchReport(aggregate, report);
	}
	return { aggregate, supersededBy };
}

const SUPERSEDED_MESSAGE = "Superseded by release ";

/** Ship still needs one valid report per planned batch when superseded. */
function supersededBatchReport(
	batch: string[],
	release: string,
	mode: "schema" | "projection",
	toolIds: Record<string, string> | undefined,
): ToolSchemaSyncBatchReport {
	return toBatchReport({
		appId: "",
		mode,
		source: "rpc",
		target: "both",
		apply: true,
		total: batch.length,
		planned: 0,
		created: 0,
		updated: 0,
		deleted: 0,
		inSync: 0,
		skipped: batch.length,
		failed: 0,
		items: batch.map((key) => ({
			toolUuid: null,
			toolId: mode === "projection" ? (toolIds?.[key] ?? key) : key,
			endpoint: mode === "projection" ? key : null,
			status: "skipped" as const,
			changed: [],
			message: `${SUPERSEDED_MESSAGE}${release}`,
		})),
	});
}

function supersededReleaseOf(
	report: ToolSchemaSyncBatchReport,
): string | undefined {
	const message = report.items.find(
		(item) =>
			item.status === "skipped" && item.message?.startsWith(SUPERSEDED_MESSAGE),
	)?.message;
	return message?.slice(SUPERSEDED_MESSAGE.length);
}

function pickToolIds(
	toolIds: Record<string, string> | undefined,
	batch: string[],
): Record<string, string> | undefined {
	if (!toolIds) return undefined;
	const slice: Record<string, string> = {};
	for (const key of batch) {
		const resolved = toolIds[key];
		if (resolved) slice[key] = resolved;
	}
	return slice;
}
