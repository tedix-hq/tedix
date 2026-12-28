import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import {
	resolveCodeResult as resolveGatewayCodeResult,
	truncationErrorMessage,
} from "./code-result";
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
	signal?: AbortSignal,
) {
	return resolveGatewayCodeResult(
		(source) =>
			this.callTool("code", { code: source }, { retryable: true, signal }),
		payload,
	);
}

/**
 * Call a Home read and return its complete result, without the gateway
 * envelope. Throws when the gateway could not keep the whole result, so a
 * preview is never read as the answer.
 */
export async function readWholeHomeTool(
	this: HomeToolClient,
	toolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<unknown> {
	const payload = await callHomeTool.call(this, toolName, args, {
		retryable: true,
		signal,
	});
	const normalized = await resolveCodeResult.call(this, payload, signal);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return normalized.value;
}
