import { coreDb } from "@tedix/db/core-store/scope";
import { inferCatalogToolOutputSchemas } from "@tedix/db/queries/tools/output-inference";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import { callMcpTool } from "../lib/mcp-client";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { generateTestInput } from "../lib/test-input-generator";
import { generateSmartTestInput } from "../lib/tool-evaluator";
import { truncateOutput, validateToolOutput } from "../lib/tool-test-output";
import type { KernelExecutionAttempt } from "../rpc/routers/kernel/gateway-attribution";
import { configuredKernelRouteModel } from "../rpc/routers/kernel/llm";
import { executeJevJudgment } from "../services/jev-judgment";
import {
	OUTPUT_QUALITY_QUESTIONS,
	scoreOutputQuality,
} from "../services/jev-output-quality";
import type { ToolTestCase } from "./tool-test-cases";
import type { ToolTestType } from "./tool-test-params";

export async function runToolTest(
	env: CloudflareEnv,
	tool: ToolTestCase,
	timeout: number,
	testType: ToolTestType,
	workflowId: string,
	platformOrgId: string | null,
): Promise<{
	success: boolean;
	latencyMs: number;
	errorMessage?: string;
	errorClass?: "validation" | "timeout" | "auth" | "server_error" | "unknown";
	inputUsed: Record<string, unknown>;
	outputReceived: Record<string, unknown> | undefined;
	outputValid: boolean;
	aiModel?: string;
	aiPromptUsed?: string;
	aiOutputQualityScore?: number;
	aiTokensUsed?: number;
}> {
	let testInput: Record<string, unknown>;
	let aiPrompt: string | undefined;
	let aiInputTokens = 0;
	let inputModelRef: string | undefined;

	if (testType === "ai_eval") {
		// Provider policy picks one model, subject to billing admission. A
		// refusal keeps deterministic input without trying another route.
		try {
			if (!platformOrgId)
				throw new Error(
					"Tool model evaluation requires organization attribution",
				);
			const selected = await configuredKernelRouteModel(env, {
				organizationId: platformOrgId,
				source: "evaluation",
				runId: workflowId,
				sessionKey: `tool-test:${workflowId}:${tool.id}`,
			});
			if (!selected) throw new Error("No evaluation model admitted");
			const aiResult = await generateSmartTestInput(selected, {
				name: tool.toolName,
				description: tool.description || undefined,
				inputSchema: tool.inputSchema || undefined,
			});
			testInput = aiResult.input;
			aiInputTokens = aiResult.tokensUsed;
			if (aiResult.modelGenerated) {
				aiPrompt = aiResult.prompt;
				inputModelRef = selected.modelRef;
			}
		} catch {
			testInput = generateTestInput(tool.inputSchema);
		}
	} else {
		testInput = generateTestInput(tool.inputSchema);
	}

	const result = await callMcpTool(tool.mcpEndpoint, tool.toolName, testInput, {
		timeout,
	});

	const rawResult = result.rawResult;
	if (result.success && !result.isError && rawResult) {
		try {
			await inferCatalogToolOutputSchemas(
				coreDb(env),
				tool.catalogAppId,
				tool.toolName,
				() => unwrapCallToolResult(rawResult, tool.toolName),
			);
		} catch (error) {
			// Advisory inference must not change the tool test's outcome.
			console.warn(
				"[Tool Test] Output schema inference unavailable",
				safeExceptionTopology(error),
			);
		}
	}

	const validation = validateToolOutput(result.output);

	let aiQualityScore: number | undefined;
	let aiQualityTokens = 0;
	let qualityModel: string | undefined;
	if (testType === "ai_eval" && result.success) {
		const attempts: KernelExecutionAttempt[] = [];
		try {
			const qualityResult = await scoreOutputQuality(
				async (state) => {
					const db = coreDb(env);
					if (!platformOrgId) return { result: null, tokensUsed: 0 };
					const judgment = await executeJevJudgment({
						db,
						env,
						context: {
							organizationId: platformOrgId,
							runId: workflowId,
							sessionKey: `tool-test:${workflowId}:${tool.id}`,
							executionAttempts: attempts,
						},
						state,
						questions: OUTPUT_QUALITY_QUESTIONS,
						source: "system:tool-output-quality",
						billingSource: "system",
						sessionType: "unattributed",
						timeoutMs: 5000,
					});
					return {
						result: judgment,
						tokensUsed: attempts.reduce(
							(sum, attempt) =>
								sum +
								(attempt.usage?.inputTokens ?? 0) +
								(attempt.usage?.outputTokens ?? 0),
							0,
						),
					};
				},
				{ name: tool.toolName, description: tool.description || undefined },
				testInput,
				result.output,
			);
			aiQualityScore = qualityResult.qualityScore;
			qualityModel = qualityResult.model;
		} catch {
			console.warn("[Tool Test] Jev quality assessment unavailable");
		} finally {
			// Retain real reported paid usage even if answer validation/persistence failed.
			aiQualityTokens = attempts.reduce(
				(sum, attempt) =>
					sum +
					(attempt.usage?.inputTokens ?? 0) +
					(attempt.usage?.outputTokens ?? 0),
				0,
			);
		}
	}

	const errorClass = mapErrorCode(result.errorCode);

	let outputReceived: Record<string, unknown> | undefined;
	const truncatedOutput = truncateOutput(result.output, 10000);
	if (truncatedOutput !== null && truncatedOutput !== undefined) {
		if (
			typeof truncatedOutput === "object" &&
			!Array.isArray(truncatedOutput)
		) {
			outputReceived = truncatedOutput as Record<string, unknown>;
		} else {
			outputReceived = { value: truncatedOutput };
		}
	}

	return {
		success: result.success,
		latencyMs: result.latencyMs,
		errorMessage: result.error,
		errorClass,
		inputUsed: testInput,
		outputReceived,
		outputValid: validation.valid,
		aiModel: qualityModel ?? inputModelRef,
		aiPromptUsed: aiPrompt,
		aiOutputQualityScore: aiQualityScore,
		aiTokensUsed:
			aiInputTokens + aiQualityTokens > 0
				? aiInputTokens + aiQualityTokens
				: undefined,
	};
}

function mapErrorCode(
	errorCode: string | undefined,
): "validation" | "timeout" | "auth" | "server_error" | "unknown" | undefined {
	if (!errorCode) return undefined;

	switch (errorCode) {
		case "TIMEOUT":
			return "timeout";
		case "AUTH_REQUIRED":
			return "auth";
		case "INVALID_URL":
		case "INVALID_PROTOCOL":
			return "validation";
		case "CONNECTION_REFUSED":
		case "BLOCKED":
		case "DNS":
		case "TLS":
			return "server_error";
		default:
			return "unknown";
	}
}
