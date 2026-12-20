import type { createMcpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import type { AgentMcpTools } from "./mcp-mount";
import { jsonToolResult } from "./platform-tool-result";

export function registerDurableCodeTools(
	server: ReturnType<typeof createMcpServer>,
	tools: AgentMcpTools,
): void {
	if (tools.runDurableCode) {
		server.registerTool(
			"run_durable_code",
			{
				title: "run_durable_code",
				description: [
					"Run generated JavaScript on this tedi's durable Code Mode runtime.",
					"Use for multi-call programs, side effects, or work that may pause for approval. The execution log survives Durable Object hibernation and deploys.",
					"Use the gateway `code` tool for bounded read-only batches, a direct tool for one known call, and a Workflow for known long-running orchestration.",
				].join(" "),
				inputSchema: {
					code: z.string().min(1).max(1_000_000),
				},
				annotations: { readOnlyHint: false },
			},
			async ({ code }) => jsonToolResult(await tools.runDurableCode!({ code })),
		);
	}

	if (tools.searchDurableCode) {
		server.registerTool(
			"search_durable_code",
			{
				title: "search_durable_code",
				description:
					"Search this tedi's durable Code Mode connector methods and saved snippets. Results identify methods that require approval.",
				inputSchema: { query: z.string().min(1).max(500) },
				annotations: { readOnlyHint: false },
			},
			async ({ query }) =>
				jsonToolResult(await tools.searchDurableCode!({ query })),
		);
	}

	if (tools.describeDurableCode) {
		server.registerTool(
			"describe_durable_code",
			{
				title: "describe_durable_code",
				description:
					"Get TypeScript documentation for one durable Code Mode connector method or saved snippet.",
				inputSchema: { target: z.string().min(1).max(500) },
				annotations: { readOnlyHint: true },
			},
			async ({ target }) =>
				jsonToolResult(await tools.describeDurableCode!({ target })),
		);
	}

	if (tools.getCodeExecution) {
		server.registerTool(
			"get_code_execution",
			{
				title: "get_code_execution",
				description: "Read one durable Code Mode execution and its replay log.",
				inputSchema: { execution_id: z.string().min(1) },
				annotations: { readOnlyHint: true },
			},
			async ({ execution_id }) =>
				jsonToolResult(await tools.getCodeExecution!({ execution_id })),
		);
	}

	if (tools.listCodeExecutions) {
		server.registerTool(
			"list_code_executions",
			{
				title: "list_code_executions",
				description: "List this tedi's durable Code Mode execution history.",
				inputSchema: { limit: z.number().int().positive().max(100).optional() },
				annotations: { readOnlyHint: true },
			},
			async ({ limit }) =>
				jsonToolResult(await tools.listCodeExecutions!({ limit })),
		);
	}

	if (tools.approveCodeExecution) {
		server.registerTool(
			"approve_code_execution",
			{
				title: "approve_code_execution",
				description:
					"Approve the next pending connector action and resume the durable program by deterministic replay.",
				inputSchema: { execution_id: z.string().min(1) },
				annotations: { readOnlyHint: false },
			},
			async ({ execution_id }) =>
				jsonToolResult(await tools.approveCodeExecution!({ execution_id })),
		);
	}

	if (tools.rejectCodeExecution) {
		server.registerTool(
			"reject_code_execution",
			{
				title: "reject_code_execution",
				description:
					"Reject one pending connector action and end the execution.",
				inputSchema: {
					execution_id: z.string().min(1),
					seq: z.number().int().min(0),
				},
				annotations: { readOnlyHint: false },
			},
			async ({ execution_id, seq }) =>
				jsonToolResult(await tools.rejectCodeExecution!({ execution_id, seq })),
		);
	}

	if (tools.rollbackCodeExecution) {
		server.registerTool(
			"rollback_code_execution",
			{
				title: "rollback_code_execution",
				description:
					"Run available connector compensations in reverse order. Calls without a registered compensation cannot be undone.",
				inputSchema: { execution_id: z.string().min(1) },
				annotations: { readOnlyHint: false },
			},
			async ({ execution_id }) =>
				jsonToolResult(await tools.rollbackCodeExecution!({ execution_id })),
		);
	}

	if (tools.recoverCodeExecution) {
		server.registerTool(
			"recover_code_execution",
			{
				title: "recover_code_execution",
				description:
					"Record a stale interrupted execution as completion unconfirmed. Preserves effects and history; never repeats actions.",
				inputSchema: { execution_id: z.string().min(1).max(256) },
				annotations: { readOnlyHint: false },
			},
			async (args) => jsonToolResult(await tools.recoverCodeExecution!(args)),
		);
	}
}
