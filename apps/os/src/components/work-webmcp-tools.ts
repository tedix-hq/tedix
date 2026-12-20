import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import {
	buildWorkApprovalInboxTool,
	buildWorkItemReadTools,
	buildWorkItemWriteTools,
} from "./work-webmcp-tool-definitions";

export interface WorkWebMcpDeps {
	queryClient: QueryClient;
}

/** Build the Work-scope WebMCP tool set. Pure so tests can drive execute(). */
export function buildWorkWebMcpTools(deps: WorkWebMcpDeps): WebMcpToolDef[] {
	return [
		...buildWorkItemReadTools(),
		...buildWorkItemWriteTools(deps.queryClient),
		buildWorkApprovalInboxTool(),
	];
}

/** Register the Work-scope WebMCP tools for the lifetime of the Work shell. */
export function WorkWebMcpTools() {
	const queryClient = useQueryClient();
	useWebMcpTools("work", () => buildWorkWebMcpTools({ queryClient }), [
		queryClient,
	]);
	return null;
}
