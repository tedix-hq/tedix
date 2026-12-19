import { RAW_API_KEY_MESSAGE } from "./auth-messages";
import type { AuthResolution } from "./shared";

export function readMcpAuthHeaders(): AuthResolution | null {
	const bearerToken = process.env.TEDIX_MCP_BEARER_TOKEN?.trim();
	if (bearerToken) {
		return {
			headers: { Authorization: `Bearer ${bearerToken}` },
			source: "bearer",
		};
	}

	const mcpApiKey = process.env.TEDIX_MCP_API_KEY?.trim();
	if (!mcpApiKey) return null;
	if (mcpApiKey.startsWith("sk_")) throw new Error(RAW_API_KEY_MESSAGE);
	return {
		headers: { "X-API-Key": mcpApiKey },
		source: "mcp-api-key",
	};
}
