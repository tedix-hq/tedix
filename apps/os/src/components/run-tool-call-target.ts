import type { SkillWorkflowToolCall } from "@tedix/api-contract/schemas/skill-move-schemas";

/**
 * The MCP call target as the receipt records it. Namespace + method is the
 * governed identity of a tool call; the step name is only the workflow step it
 * ran inside, so it is a fallback, never a substitute.
 */
export function toolCallTarget(call: SkillWorkflowToolCall): string {
	if (call.namespace && call.method) return `${call.namespace}.${call.method}`;
	return call.method ?? call.namespace ?? call.name;
}
