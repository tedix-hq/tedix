import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import { resolveInternalTransportTimeout } from "./mcp/handler-transport-timeouts";

function positiveFiniteTimeout(timeout: unknown): number | undefined {
	return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
		? timeout
		: undefined;
}

export function resolveCodeModeTimeoutMs(timeout: unknown): number {
	return positiveFiniteTimeout(timeout) ?? TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS;
}

/** Resolve trusted execution budgets from the same configuration used by handlers. */
export function toolResponseTimeoutMs(
	toolName: string,
	config: Record<string, unknown> | null | undefined,
	mcpConfig?: { codeMode?: boolean; codeModeTimeout?: unknown } | null,
	args?: Record<string, unknown>,
): number | undefined {
	if (toolName === "code" && mcpConfig?.codeMode === true) {
		return resolveCodeModeTimeoutMs(mcpConfig.codeModeTimeout);
	}
	const configuredTimeout = positiveFiniteTimeout(config?.timeout);
	const transport = config?.transport ?? "rpc";
	if (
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
