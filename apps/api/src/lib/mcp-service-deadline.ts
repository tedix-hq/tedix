const MCP_SERVICE_TIMEOUT_MS = 2_000;

export class McpServiceTimeoutError extends Error {}

/**
 * Run one MCP service call, including response parsing, within a deadline.
 * Aborts the request on timeout and rejects even if the binding ignores abort.
 */
export async function withMcpServiceDeadline<T>(
	call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			call(controller.signal),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new McpServiceTimeoutError("MCP service call timed out"));
					controller.abort();
				}, MCP_SERVICE_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
