import { hashArguments, hashValue } from "@tedix/agent-governance/hash";
import type { AppTool } from "./server-context";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";

/** Presentation only: keep the stored schema intact for upstream argument stripping. */
export function withDestructiveApprovalSchema(
	tool: Pick<AppTool, "inputSchema">,
	annotations: ToolAnnotations | undefined,
): AppTool["inputSchema"] {
	if (annotations?.destructiveHint !== true) return tool.inputSchema;
	return {
		...tool.inputSchema,
		properties: {
			confirmDestructive: {
				type: "boolean",
				description:
					"Explicit confirmation of this action under existing user authorization. Set true only when authorized and provide a non-empty reason. Does not bypass scope or approval policy.",
			},
			reason: {
				type: "string",
				description:
					"Non-empty explanation of the authorization for this action, required when confirmDestructive is true.",
			},
			...tool.inputSchema.properties,
		},
	};
}

/**
 * Remove Tedix-only stateless approval fields before dispatching tool input.
 *
 * External and MCP-backed tools can accept these fields through the gateway's
 * lenient validation so Code Mode can authorize a destructive call, but their
 * upstream schemas do not know about Tedix governance. Preserve any field the
 * tool explicitly declares because it is then part of the tool's real input
 * contract rather than only a gateway approval envelope.
 */
export function stripDestructiveApprovalArgs(
	tool: Pick<AppTool, "inputSchema">,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const properties = tool.inputSchema.properties ?? {};
	const stripConfirmation = !Object.hasOwn(properties, "confirmDestructive");
	const stripReason = !Object.hasOwn(properties, "reason");
	if (!stripConfirmation && !stripReason) return args;

	const executionArgs = { ...args };
	if (stripConfirmation) delete executionArgs.confirmDestructive;
	if (stripReason) delete executionArgs.reason;
	return executionArgs;
}

/**
 * Binding for an elicited approval on a direct tool call, so an answer given
 * for one call cannot approve another. The signed `requestState` carries it
 * and the retry must produce the same value. It covers the tool id and the
 * call's arguments without the approval-only fields a client may add on the
 * retry (`confirmDestructive` and `reason`, unless the tool declares them as
 * real input); `requestState` and the input responses travel in `_meta`,
 * never in the arguments. Code Mode binds its program source and inner
 * arguments instead.
 *
 * `requestBindingArgsHash` is the change record's `argsHash` of this call:
 * `hashArguments` of the arguments as sent, approval-only fields included,
 * because the record hashes those. A retry passes the binding only when it
 * differs from the approved call in those fields alone, so the approval
 * covered exactly the recorded call.
 */
export async function textToolRequestBinding(
	tool: Pick<AppTool, "toolId" | "inputSchema">,
	args: Record<string, unknown>,
): Promise<{ requestBinding: string; requestBindingArgsHash: string }> {
	return {
		requestBinding: await hashValue([
			"tedix.tool-call-approval-binding.v1",
			tool.toolId,
			await hashArguments(stripDestructiveApprovalArgs(tool, args)),
		]),
		requestBindingArgsHash: await hashArguments(args),
	};
}
