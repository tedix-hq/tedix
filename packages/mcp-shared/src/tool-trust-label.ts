/** The `_meta` key carrying the gateway's trust label on every tool result. */
export const TOOL_TRUST_META_KEY = "com.tedix/trust";

export interface ToolTrustLabel {
	integrity: "trusted" | "untrusted";
	confidentiality: "public" | "private";
}

/** Third-party content enters only through these transports. */
export function isUntrustedTransport(transport: unknown): boolean {
	return transport === "external" || transport === "mcp";
}

/**
 * The result label: integrity follows the app's transport (external and
 * upstream-MCP results are third-party content), confidentiality follows the
 * tool row's `sensitiveData` declaration.
 */
export function resolveToolTrustLabel(input: {
	transport?: unknown;
	sensitiveData?: unknown;
}): ToolTrustLabel {
	return {
		integrity: isUntrustedTransport(input.transport) ? "untrusted" : "trusted",
		confidentiality: input.sensitiveData === true ? "private" : "public",
	};
}
