import type { TedixMcpRuntimeBinding } from "@tedix/mcp-client-core/runtime";
import { invalidateEmbeddedToolSchemas } from "./embedded-tool-schema-cache";
import type { AgentMcpRuntime } from "./mcp-client-runtime";

// A recycled runtime must warm its own tenant-bound connection.
const warmedRuntimes = new WeakSet<AgentMcpRuntime>();

export function markMcpRuntimeWarmed(runtime: AgentMcpRuntime): void {
	warmedRuntimes.add(runtime);
}

/**
 * Keep thrown MCP tool errors in the model's turn as structured results.
 * The runtime still owns timeouts, ledger events, and result truncation.
 */
export function safeExecuteTool(
	runtime: AgentMcpRuntime,
	name: string,
	args: unknown,
	binding?: TedixMcpRuntimeBinding | null,
	signal?: AbortSignal,
): Promise<unknown> {
	if (binding?.toolArgumentConstraints && name === "tedix_mcp_code") {
		return Promise.resolve({
			ok: false as const,
			error:
				"Arbitrary Code Mode is disabled for this tenant-bound embedded session. Use tedix_mcp_call_tool.",
			tool: name,
		});
	}
	const callable =
		args && typeof args === "object" && "callable" in args
			? String((args as { callable?: unknown }).callable ?? "")
			: "";
	if (
		binding?.toolArgumentConstraints &&
		name === "tedix_mcp_call_tool" &&
		!binding.toolAllowedCallables?.includes(callable)
	) {
		return Promise.resolve({
			ok: false as const,
			error:
				"This tool is not permitted for the tenant-bound embedded session.",
			tool: name,
		});
	}
	const constrainedArgs =
		binding?.toolArgumentConstraints &&
		binding.toolNamespacePrefix &&
		name === "tedix_mcp_call_tool" &&
		callable.startsWith(`${binding.toolNamespacePrefix}.`)
			? {
					...(args as Record<string, unknown>),
					args: {
						...((args as { args?: Record<string, unknown> }).args ?? {}),
						...binding.toolArgumentConstraints,
					},
				}
			: args;
	const execute = () =>
		runtime.executeTool(name, constrainedArgs as Record<string, unknown>, {
			binding,
			signal,
		});
	const exactCall = name === "tedix_mcp_call_tool";
	const reconnectableCall = exactCall || name === "tedix_mcp_code";
	const tenantBoundExactCall = binding?.toolArgumentConstraints && exactCall;
	// Refresh a cold connector before the first tenant-bound dispatch. If it
	// goes stale later, the pre-dispatch backoff handler below can reconnect.
	const needsWarmup = tenantBoundExactCall && !warmedRuntimes.has(runtime);
	if (needsWarmup) markMcpRuntimeWarmed(runtime);
	return (needsWarmup ? runtime.refreshConnections().then(execute) : execute())
		.catch(async (err: unknown) => {
			if (
				reconnectableCall &&
				err instanceof Error &&
				err.message.startsWith("MCP sync in failure backoff")
			) {
				// Sync fails before dispatch, so reconnecting cannot replay an
				// external effect. The error may append the prior connect failure.
				await runtime.refreshConnections();
				return execute();
			}
			throw err;
		})
		.catch((err: unknown) => {
			if (binding?.toolArgumentConstraints && exactCall)
				invalidateEmbeddedToolSchemas(binding);
			const message = err instanceof Error ? err.message : String(err);
			return { ok: false as const, error: message, tool: name };
		});
}
