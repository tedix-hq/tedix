import type { WorkspaceRuntimeRpc } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import { createError, ErrorCodes } from "../rpc/orpc";

/**
 * The workspace Worker's service binding. The generated binding type cannot
 * see another Worker's methods, so this is the one place that names them.
 */
export function workspaceRuntime(
	bindings: object,
): WorkspaceRuntimeRpc | undefined {
	return (bindings as { WORKSPACE_RUNTIME?: WorkspaceRuntimeRpc })
		.WORKSPACE_RUNTIME;
}

export function requireWorkspaceRuntime(bindings: object): WorkspaceRuntimeRpc {
	const runtime = workspaceRuntime(bindings);
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace runtime unavailable",
		);
	return runtime;
}
