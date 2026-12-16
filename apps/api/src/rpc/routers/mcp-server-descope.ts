import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import { updateApp } from "@tedix/db/queries/app-records";
import type { McpConfig } from "@tedix/db/schema/apps";
import { createError, ErrorCodes } from "../orpc";

export function buildUpdatedMcpConfig(params: {
	mcpConfig: McpConfig | null | undefined;
	changes: Partial<McpConfig>;
	scopeSyncChanges?: Record<string, unknown>;
}): McpConfig {
	const { mcpConfig, changes, scopeSyncChanges } = params;
	return {
		...mcpConfig,
		...changes,
		scopeSync: {
			...(mcpConfig?.scopeSync as Record<string, unknown> | undefined),
			...scopeSyncChanges,
		},
	};
}

function isDescopeUnreachable(error: unknown): boolean {
	if (error instanceof TypeError) return true;
	return (
		error instanceof Error &&
		(error.name === "AbortError" || error.name === "TimeoutError")
	);
}

export function descopeGatewayError(error: unknown) {
	return isDescopeUnreachable(error)
		? createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Descope is temporarily unreachable. Try again shortly.",
			)
		: createError(
				ErrorCodes.BAD_GATEWAY,
				"Descope rejected the MCP server request.",
			);
}

export async function callDescope<T>(
	operation: string,
	call: () => Promise<T>,
): Promise<T> {
	try {
		return await call();
	} catch (error) {
		console.error(`[MCP Server] Descope ${operation} failed`, {
			exception: safeExceptionTopology(error),
		});
		throw descopeGatewayError(error);
	}
}

export async function persistMcpConfig(
	db: DbClient,
	appId: string,
	metadata: Record<string, unknown> | null | undefined,
	mcpConfig: McpConfig,
) {
	await updateApp(db, appId, {
		metadata: {
			...metadata,
			mcpConfig,
		},
	});
}
