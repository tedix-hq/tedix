import type { RpcToolResult } from "./handler-types";

/** A broken stored tool row or request setup: the caller cannot fix it. */
export const toolConfigInvalid = (error: string): RpcToolResult => ({
	status: 500,
	data: { code: "TOOL_CONFIG_INVALID", retryable: false, error },
});
