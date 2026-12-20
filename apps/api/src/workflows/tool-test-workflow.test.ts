import "@tedix/db/test/register-mocked-d1-client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
const evaluationMocks = vi.hoisted(() => ({
	judge: vi.fn(),
	call: vi.fn(),
	generate: vi.fn(),
	infer: vi.fn(),
}));
vi.mock("@tedix/db/queries/tools/output-inference", () => ({
	inferCatalogToolOutputSchemas: evaluationMocks.infer,
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("../services/jev-judgment", () => ({
	executeJevJudgment: evaluationMocks.judge,
}));
vi.mock("../lib/mcp-client", () => ({ callMcpTool: evaluationMocks.call }));
vi.mock("../lib/tool-evaluator", () => ({
	generateSmartTestInput: evaluationMocks.generate,
}));
vi.mock("../rpc/routers/kernel/llm", () => ({
	configuredKernelRouteModel: vi
		.fn()
		.mockResolvedValue({ model: {}, attempts: [], modelRef: "test/model" }),
}));
import type { KernelExecutionAttempt } from "../rpc/routers/kernel/gateway-attribution";
import { runToolTest } from "./tool-test-invocation";

it("uses Jev by default for ai_eval and retains actual usage on rejected judgment", async () => {
	evaluationMocks.generate.mockResolvedValue({
		input: { id: "o1" },
		prompt: "generated",
		tokensUsed: 8,
		modelGenerated: true,
	});
	evaluationMocks.call.mockResolvedValue({
		success: true,
		latencyMs: 1,
		output: { status: "shipped" },
	});
	evaluationMocks.judge.mockImplementation(
		async ({
			context,
		}: {
			context: { executionAttempts: KernelExecutionAttempt[] };
		}) => {
			context.executionAttempts.push({
				usage: { inputTokens: 100, outputTokens: 5 },
			} as KernelExecutionAttempt);
			return null;
		},
	);
	const result = await runToolTest(
		{ DB: {} } as CloudflareEnv,
		{
			id: "tool-id",
			catalogAppId: "catalog-app-id",
			toolName: "get_order",
			description: null,
			inputSchema: null,
			mcpEndpoint: "https://example.test/mcp",
			appName: "Orders",
		},
		1000,
		"ai_eval",
		"workflow-id",
		"platform-org",
	);
	expect(evaluationMocks.judge).toHaveBeenCalledWith(
		expect.objectContaining({
			source: "system:tool-output-quality",
			context: expect.objectContaining({
				organizationId: "platform-org",
				runId: "workflow-id",
				sessionKey: "tool-test:workflow-id:tool-id",
			}),
		}),
	);
	expect(result.aiOutputQualityScore).toBeUndefined();
	expect(result.aiTokensUsed).toBe(113);
	expect(result.success).toBe(true);
	expect(result.outputValid).toBe(true);
});
