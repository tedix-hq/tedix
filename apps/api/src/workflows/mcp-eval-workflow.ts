import { generateText, jsonSchema, stepCountIs } from "ai";
import { admitEvaluationModel } from "../rpc/routers/kernel/llm";

/**
 * McpEvalWorkflow - Async LLM-powered MCP tool routing evaluation
 *
 * Flow:
 * 1. MCP Connect - Initialize MCP session via MCP_SERVICE binding
 * 2. Tool Discovery - List all available tools
 * 3. Test Generation - Build test suite (custom or auto-generated)
 * 4. LLM Evaluation - Run each test through the model admitted from the app
 *    owner's Providers (or the explicit calibration pin) and its metered route
 * 5. Scoring - Calculate pass/fail rates; the result is the workflow output,
 *    read with get_workflow_status
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";

import { coreDb } from "@tedix/db/core-store/scope";
import { withCoreStoreSteps } from "./core-store-step";
import { getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";

import { buildMcpHost, buildMcpUrl } from "../lib/mcp-client";

import { FirstPartyMcpError } from "../lib/first-party-mcp";
import { listMcpEvalTools, type McpEvalTool } from "./mcp-eval-client";

// =============================================================================
// Types
// =============================================================================

export interface McpEvalWorkflowParams {
	appSlug: string;
	/** Calibration pin; without one the app owner's Providers choose. */
	model?: string;
	customTests?: Array<{
		title: string;
		prompt: string;
		expectedTools: string[];
	}>;
}

type McpTool = McpEvalTool;

interface EvalTestCase {
	title: string;
	prompt: string;
	expectedTools: string[];
}

interface EvalTestResult {
	title: string;
	prompt: string;
	expectedTools: string[];
	calledTools: string[];
	passed: boolean;
	durationMs: number;
	error?: string;
}

// =============================================================================
// Metered model selection and tool evaluation
// =============================================================================

interface OpenAIToolDef {
	name: string;
	description: string;
	input_schema: Record<string, unknown>;
}

async function callLlmWithTools(
	env: CloudflareEnv,
	model: string,
	prompt: string,
	tools: OpenAIToolDef[],
	// The evaluated app's owning org (apps.organizationId is NOT NULL): its
	// Providers admit the model and every call is billed to it.
	organizationId: string,
): Promise<{ calledTools: string[]; error?: string }> {
	const selected = await admitEvaluationModel(env, { organizationId }, model);
	if (!selected)
		throw new Error(
			`Evaluation model ${model} is no longer available from the app owner's Providers`,
		);
	const result = await generateText({
		model: selected.model,
		prompt,
		abortSignal: AbortSignal.timeout(60_000),
		maxOutputTokens: 1024,
		stopWhen: stepCountIs(5),
		tools: Object.fromEntries(
			tools.map((tool) => [
				tool.name,
				{
					description: tool.description,
					inputSchema: jsonSchema(tool.input_schema),
					execute: async () => ({ status: "ok", data: "mock eval result" }),
				},
			]),
		),
	});
	return {
		calledTools: result.steps.flatMap((step) =>
			step.toolCalls.map((call) => call.toolName),
		),
	};
}

// =============================================================================
// Test Generation
// =============================================================================

function generateAutoTests(tools: McpTool[]): EvalTestCase[] {
	return tools.slice(0, 20).map((tool) => ({
		title: `route-to-${tool.name}`,
		prompt: tool.description
			? `${tool.description}. Use the ${tool.name} tool.`
			: `Use the ${tool.name} tool to perform its function.`,
		expectedTools: [tool.name],
	}));
}

function buildMcpEvalTestSuite(
	tools: McpTool[],
	customTests?: McpEvalWorkflowParams["customTests"],
): { suite: EvalTestCase[]; source: "custom" | "auto-generated" } {
	return customTests && customTests.length > 0
		? { suite: customTests, source: "custom" }
		: { suite: generateAutoTests(tools), source: "auto-generated" };
}

// =============================================================================
// Workflow
// =============================================================================

export class McpEvalWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	McpEvalWorkflowParams
> {
	async run(event: WorkflowEvent<McpEvalWorkflowParams>, step: WorkflowStep) {
		step = withCoreStoreSteps(this.env, step);
		const { appSlug, customTests } = event.payload;
		const overallStart = Date.now();

		// Step 1: Connect to MCP and list tools
		const rawTools = await step.do(
			"mcp-connect-and-list-tools",
			{ retries: { limit: 2, delay: "5 seconds" } },
			async () => {
				const mcpBaseUrl = this.env.MCP_URL;
				if (!mcpBaseUrl) throw new NonRetryableError("MCP_URL not configured");

				const mcpService = this.env.MCP_SERVICE;
				if (!mcpService)
					throw new NonRetryableError("MCP_SERVICE binding not available");

				const mcpUrl = buildMcpUrl(mcpBaseUrl);
				const mcpHost = buildMcpHost(appSlug, mcpBaseUrl);

				let foundTools: McpTool[];
				try {
					foundTools = await listMcpEvalTools({
						fetch: (url, init) => mcpService.fetch(url, init),
						mcpUrl,
						mcpHost,
					});
				} catch (error) {
					if (
						error instanceof FirstPartyMcpError &&
						error.kind === "unsupported_protocol"
					) {
						throw new NonRetryableError(
							`Tedix MCP host does not advertise required protocol ${MCP_MODERN_PROTOCOL_VERSION}`,
						);
					}
					throw error;
				}
				if (foundTools.length === 0)
					throw new Error("No tools found on MCP server");

				return foundTools;
			},
		);
		const tools = rawTools as McpTool[];

		// Step 2: Build test suite (custom tests or tool-derived tests)
		const rawTests = await step.do(
			"build-test-suite",
			async (): Promise<EvalTestCase[]> =>
				buildMcpEvalTestSuite(tools, customTests).suite,
		);
		const tests = rawTests as EvalTestCase[];

		// Step 3: Run each test (1 at a time for LLM).
		// Build OpenAI tool definitions
		const openaiTools: OpenAIToolDef[] = tools.map((t) => ({
			name: t.name,
			description: t.description || `Tool: ${t.name}`,
			input_schema: t.inputSchema || { type: "object", properties: {} },
		}));

		// The evaluated app's owning org (apps.organizationId is NOT NULL) --
		// threaded into the selected model transport below for billing attribution.
		const organizationId = await step.do(
			"resolve-app-organization",
			async () => {
				const evaluatedApp = await getAppByUniqueSlug(
					coreDb(this.env),
					appSlug,
				);
				if (!evaluatedApp?.organizationId) {
					throw new NonRetryableError(
						`Cannot bill MCP evaluation for missing app: ${appSlug}`,
					);
				}
				return evaluatedApp.organizationId;
			},
		);

		// Admit once; every test then re-admits this exact ref, so a route that
		// is switched off, hidden or capped mid-run fails rather than changes.
		const model = await step.do("admit-evaluation-model", async () => {
			const selected = await admitEvaluationModel(
				this.env,
				{ organizationId },
				event.payload.model,
			);
			if (!selected)
				throw new NonRetryableError(
					event.payload.model
						? `Evaluation model ${event.payload.model} is not available from the app owner's Providers`
						: "The app owner's Providers offer no tool-capable evaluation model",
				);
			return selected.modelRef;
		});

		const results: EvalTestResult[] = [];

		for (let i = 0; i < tests.length; i++) {
			const test = tests[i]!;
			const rawTestResult = await step.do(
				`eval-test-${i}-${test.title.slice(0, 30)}`,
				{ retries: { limit: 1, delay: "3 seconds" } },
				async (): Promise<EvalTestResult> => {
					const start = Date.now();
					try {
						const { calledTools, error } = await callLlmWithTools(
							this.env,
							model,
							test.prompt,
							openaiTools,
							organizationId,
						);

						const passed = test.expectedTools.every((t) =>
							calledTools.includes(t),
						);

						return {
							title: test.title,
							prompt: test.prompt,
							expectedTools: test.expectedTools,
							calledTools,
							passed,
							durationMs: Date.now() - start,
							error,
						};
					} catch (err) {
						return {
							title: test.title,
							prompt: test.prompt,
							expectedTools: test.expectedTools,
							calledTools: [],
							passed: false,
							durationMs: Date.now() - start,
							error: err instanceof Error ? err.message : String(err),
						};
					}
				},
			);
			results.push(rawTestResult as EvalTestResult);
		}

		// Step 4: Score; get_workflow_status returns this as the run's output.
		const passed = results.filter((r) => r.passed).length;
		return {
			appSlug,
			model,
			totalTests: results.length,
			passed,
			failed: results.length - passed,
			score:
				results.length > 0 ? Math.round((passed / results.length) * 100) : 0,
			durationMs: Date.now() - overallStart,
			tests: results,
		};
	}
}
