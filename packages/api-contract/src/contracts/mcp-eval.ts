import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * MCP Eval Contract for oRPC
 * Async LLM-powered MCP tool routing evaluation
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";
import { ModelRefSchema } from "../schemas/model-catalog";

// =============================================================================
// SCHEMAS
// =============================================================================

const EvalTestSchema = z.object({
	title: z.string().max(200).describe("Test case name"),
	prompt: z.string().max(4_000).describe("User prompt to send to the LLM"),
	expectedTools: z
		.array(z.string().max(200))
		.max(20)
		.describe("Tools expected to be called"),
});

export const RunEvalInputSchema = z.object({
	appSlug: z.string().min(1).describe("App slug to evaluate"),
	model: ModelRefSchema.optional().describe(
		"Calibration pin: a model the app owner's Providers offer for tool calls. Omit to let those Providers choose.",
	),
	customTests: z
		.array(EvalTestSchema)
		.max(20)
		.optional()
		.describe("Custom test cases (if omitted, auto-generates from tool list)"),
});

const EvalResultSchema = z.object({
	workflowId: z.string(),
	status: z.enum(["pending"]),
	message: z.string(),
});

// =============================================================================
// CONTRACT
// =============================================================================

export const mcpEvalContract = oc
	.errors(baseErrors)
	.route({ tags: ["mcp-eval"] })
	.router({
		run: oc
			.route({
				method: "POST",
				path: "/mcp-eval/run",
				summary: "Run MCP eval",
				description:
					"Start an async LLM-powered evaluation of an app's MCP tool routing. Returns a workflowId; get_workflow_status reports progress and the scored result.",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(RunEvalInputSchema)
			.output(EvalResultSchema),
	});

export type McpEvalContract = typeof mcpEvalContract;
