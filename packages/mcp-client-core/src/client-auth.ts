import type { AuthProvider } from "@modelcontextprotocol/client";
import type { McpClientManager } from "./client-manager";
import type { ManagedConnection } from "./connections";
import { authRecoveryMessageFromResult, isAuthRecoveryError } from "./recovery";
import type { McpServerConfig } from "./types";

export async function resolveRequestHeaders(
	config: McpServerConfig,
): Promise<Record<string, string>> {
	const headers = {
		"Accept-Encoding": "identity",
		...config.headers,
	};
	if (config.headerFactory) {
		Object.assign(headers, await config.headerFactory());
	}
	return headers;
}

export function extractBearerToken(
	headers: Record<string, string>,
): string | undefined {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== "authorization") continue;
		const match = value.match(/^Bearer\s+(.+)$/i);
		return match?.[1]?.trim();
	}
	return undefined;
}

export function withoutAuthorizationHeader(
	headers: Record<string, string>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).filter(
			([key]) => key.toLowerCase() !== "authorization",
		),
	);
}

export function createSdkAuthProvider(
	config: McpServerConfig,
	initialToken: string,
): AuthProvider {
	let firstToken: string | undefined = initialToken;
	return {
		token: async () => {
			if (firstToken !== undefined) {
				const token = firstToken;
				firstToken = undefined;
				return token;
			}
			const headers = await resolveRequestHeaders(config);
			return extractBearerToken(headers);
		},
		onUnauthorized: async () => {
			config.onCredentialInvalidate?.(config.url);
		},
	};
}

export async function executeWithAuthRecovery<T>(
	manager: McpClientManager,
	serverId: string,
	operation: (conn: ManagedConnection) => Promise<T>,
	options: { allowRecovery?: boolean } = {},
): Promise<T> {
	const conn = manager.connections.get(serverId);
	if (!conn) throw new Error(`Connection "${serverId}" not found.`);
	const allowRecovery = options.allowRecovery !== false;
	try {
		return await operation(conn);
	} catch (error) {
		if (
			!allowRecovery ||
			!conn.config.headerFactory ||
			!isAuthRecoveryError(error)
		) {
			throw error;
		}
		const recovered = await manager.reconnect(serverId);
		return operation(recovered);
	}
}

export function assertNoAuthRecoveryResult(
	result: unknown,
	toolName: string,
): unknown {
	const message = authRecoveryMessageFromResult(result);
	if (!message) return result;
	throw new Error(
		`MCP tool "${toolName}" returned recoverable auth result: ${message}`,
	);
}
