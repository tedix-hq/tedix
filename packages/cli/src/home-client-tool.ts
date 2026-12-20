import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { resolveCodeResult as resolveGatewayCodeResult } from "./code-result";
import type { McpCallOptions } from "./home-client-options";

export type HomeToolClient = {
	callTool(
		toolName: string,
		args: Record<string, unknown>,
		options?: McpCallOptions,
	): Promise<unknown>;
};

export async function callHomeTool(
	this: HomeToolClient,
	toolName: string,
	args: Record<string, unknown>,
	options: McpCallOptions = {},
): Promise<unknown> {
	if (!/^[a-z][a-z0-9_]*$/.test(toolName)) {
		throw new Error(`Invalid Home tool name: ${toolName}`);
	}
	return this.callTool(
		"code",
		{
			code: `async () => await home.${toolName}(${codeModeLiteral(args)})`,
		},
		options,
	);
}

/**
 * Normalize a gateway payload, paging a handle-kept result back in full.
 * Only a result the gateway could not keep stays `truncated: true`, so readers
 * can shrink their page and retry.
 */
export async function resolveCodeResult(
	this: HomeToolClient,
	payload: unknown,
) {
	return resolveGatewayCodeResult(
		(source) => this.callTool("code", { code: source }, { retryable: true }),
		payload,
	);
}
