import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	ExecuteHomeReadOnlyToolInputSchema,
	ExecuteHomeReadOnlyToolOutputSchema,
	ListHomeReadOnlyToolsInputSchema,
	ListHomeReadOnlyToolsOutputSchema,
	ReadKernelToolResultInputSchema,
	ReadKernelToolResultOutputSchema,
} from "../schemas/kernel-runtime";

export const kernelRuntimeToolsContract = {
	executeReadOnlyTool: oc
		.route({
			method: "POST",
			path: "/read-only-tools/execute",
			summary: "Execute an explicit read-only MCP tool from Home",
			description:
				"Executes exactly one catalog-verified read-only MCP tool as the authenticated operator. This bypasses Home routing and delegation, but persists a bounded request and receipt in the selected Home conversation.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(ExecuteHomeReadOnlyToolInputSchema)
		.output(ExecuteHomeReadOnlyToolOutputSchema),

	readToolResult: oc
		.route({
			mcp: { endpointScope: "mcp:tedis.read" },
			method: "GET",
			path: "/conversations/{conversationId}/tool-results/{resultId}",
			summary: "Read a retained Home tool result",
			description:
				"Reads bounded pages or performs exact literal search over a retained result. It never replays the provider call.",
		})
		.input(ReadKernelToolResultInputSchema)
		.output(ReadKernelToolResultOutputSchema),

	listReadOnlyTools: oc
		.route({
			method: "GET",
			path: "/read-only-tools",
			summary: "List explicit read-only MCP tools available to Home",
			description:
				"Returns the organization app catalog filtered to tools whose current declaration explicitly carries readOnlyHint true. Execution revalidates the MCP wire declaration.",
			mcp: { scope: "mcp:tedis.read" },
		})
		.input(ListHomeReadOnlyToolsInputSchema)
		.output(ListHomeReadOnlyToolsOutputSchema),
};
