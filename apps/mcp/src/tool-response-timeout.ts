import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import { resolveInternalTransportTimeout } from "./mcp/handler-transport-timeouts";

/** Resolve trusted execution budgets from the same configuration used by handlers. */
export function toolResponseTimeoutMs(
	toolName: string,
	config: Record<string, unknown> | null | undefined,
	mcpConfig?: { codeMode?: boolean; codeModeTimeout?: number } | null,
	args?: Record<string, unknown>,
): number | undefined {
	const codeModeCall = toolName === "code" && mcpConfig?.codeMode === true;
	const timeout = codeModeCall
		? (mcpConfig.codeModeTimeout ?? TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS)
		: config?.timeout;
	const configuredTimeout =
		typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
			? timeout
			: undefined;
	const transport = config?.transport ?? "rpc";
	if (
		!codeModeCall &&
		typeof config?.endpoint === "string" &&
		(transport === "rpc" || transport === "rest")
	) {
		return resolveInternalTransportTimeout(
			config.endpoint,
			{ timeout: configuredTimeout },
			args,
		);
	}
	return configuredTimeout;
}
