import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	insertToolTest,
	updateToolTestMetrics,
} from "@tedix/db/queries/catalog/tool-tests";
import { getOrganizationBySlug } from "@tedix/db/queries/organizations/records";
import { toJsonRecord } from "@tedix/db/utils/json";
import { withCoreStoreSteps } from "./core-store-step";
import {
	splitToolTestsIntoBatches,
	TOOL_TEST_BATCH_SIZE,
} from "./tool-test-batching";
import { loadToolTestCases, type ToolTestCase } from "./tool-test-cases";
import { runToolTest } from "./tool-test-invocation";
import type {
	McpToolTestWorkflowParams,
	ToolTestType,
} from "./tool-test-params";

interface BatchResult {
	batchIndex: number;
	tested: number;
	successful: number;
	failed: number;
	errors: string[];
}

export class McpToolTestWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	McpToolTestWorkflowParams
> {
	async run(
		event: WorkflowEvent<McpToolTestWorkflowParams>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
		const {
			tools: explicitTargets,
			limit = 50,
			maxAgeHours = 24,
			timeout = 15000,
			testType = "programmatic",
			healthyAppsOnly = true,
		} = event.payload;

		console.log(
			`[Tool Test] Starting workflow: limit=${limit}, maxAgeHours=${maxAgeHours}, ` +
				`timeout=${timeout}ms, testType=${testType}, explicitTargets=${explicitTargets?.length ?? 0}`,
		);

		const db = coreDb(this.env);
		const platformOrgId =
			testType === "ai_eval"
				? await step.do(
						"resolve-quality-billing-org",
						async () => (await getOrganizationBySlug(db, "tedix"))?.id ?? null,
					)
				: null;

		// Keep the JSON string format so in-flight runs can replay this step.
		const toolsJson = await step.do(
			"fetch-tools-needing-test",
			{
				retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
				timeout: "2 minutes",
			},
			async () =>
				JSON.stringify(
					await loadToolTestCases(db, explicitTargets, {
						limit,
						maxAgeHours,
						healthyAppsOnly,
					}),
				),
		);

		const tools = JSON.parse(toolsJson as string) as ToolTestCase[];

		if (tools.length === 0) {
			console.log("[Tool Test] No tools need testing");
			return {
				success: true,
				message: "No tools need testing",
				toolsTested: 0,
			};
		}

		const batches = splitToolTestsIntoBatches(tools);
		const batchResults: BatchResult[] = [];

		console.log(
			`[Tool Test] Processing ${batches.length} batches of up to ${TOOL_TEST_BATCH_SIZE} tools`,
		);

		for (let i = 0; i < batches.length; i++) {
			const batch = batches[i];
			if (!batch || batch.length === 0) continue;

			const batchResult = await step.do(
				`test-batch-${i}`,
				{
					retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
					timeout: "5 minutes",
				},
				async () =>
					this.processBatch(
						i,
						batch,
						timeout,
						testType,
						event.instanceId,
						platformOrgId,
					),
			);

			const result = batchResult as BatchResult;
			batchResults.push(result);
			console.log(
				`[Tool Test] Batch ${i + 1}/${batches.length}: ${result.tested} tested, ` +
					`${result.successful} successful, ${result.failed} failed`,
			);
		}

		const totalTested = batchResults.reduce((sum, r) => sum + r.tested, 0);
		const totalSuccessful = batchResults.reduce(
			(sum, r) => sum + r.successful,
			0,
		);
		const totalFailed = batchResults.reduce((sum, r) => sum + r.failed, 0);
		const totalErrors = batchResults.reduce(
			(sum, r) => sum + r.errors.length,
			0,
		);
		const allErrors = batchResults.flatMap((r) => r.errors);

		console.log(
			`[Tool Test] Workflow complete: ${totalTested} tested, ` +
				`${totalSuccessful} successful, ${totalFailed} failed, ${totalErrors} errors`,
		);

		return {
			success: true,
			toolsTested: totalTested,
			successful: totalSuccessful,
			failed: totalFailed,
			errors: totalErrors,
			errorDetails: allErrors.slice(0, 20),
			batches: batches.length,
			testType,
		};
	}

	private async processBatch(
		batchIndex: number,
		tools: ToolTestCase[],
		timeout: number,
		testType: ToolTestType,
		workflowId: string,
		platformOrgId: string | null,
	): Promise<BatchResult> {
		const db = coreDb(this.env);
		let tested = 0;
		let successful = 0;
		let failed = 0;
		const errors: string[] = [];

		for (const tool of tools) {
			try {
				const result = await runToolTest(
					this.env,
					tool,
					timeout,
					testType,
					workflowId,
					platformOrgId,
				);

				await insertToolTest(db, {
					catalogAppId: tool.catalogAppId,
					toolName: tool.toolName,
					testType,
					inputSource:
						testType === "ai_eval" ? "ai_generated" : "schema_generated",
					success: result.success,
					latencyMs: result.latencyMs,
					errorMessage: result.errorMessage,
					errorClass: result.errorClass,
					inputUsed: toJsonRecord(result.inputUsed),
					outputReceived:
						result.outputReceived === undefined
							? undefined
							: toJsonRecord(result.outputReceived),
					outputValid: result.outputValid,
					aiModel: result.aiModel,
					aiPromptUsed: result.aiPromptUsed,
					aiOutputQualityScore: result.aiOutputQualityScore,
					aiTokensUsed: result.aiTokensUsed,
				});

				await updateToolTestMetrics(db, tool.catalogAppId, tool.toolName);

				tested++;
				if (result.success) {
					successful++;
				} else {
					failed++;
				}

				console.log(
					`[Tool Test] ${tool.appName}/${tool.toolName}: ` +
						`${result.success ? "✓" : "✗"} (${result.latencyMs}ms)`,
				);
			} catch (error) {
				const errorMessage = `${tool.appName}/${tool.toolName}: ${
					error instanceof Error ? error.message : String(error)
				}`;
				errors.push(errorMessage);
				console.error(`[Tool Test] ${errorMessage}`);
			}
		}

		return {
			batchIndex,
			tested,
			successful,
			failed,
			errors,
		};
	}
}
