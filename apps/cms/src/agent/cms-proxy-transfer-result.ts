import type { ToolResult } from "./cms-proxy-runtime";

export function transferResult(value: Record<string, unknown>): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function transferError(error: unknown): ToolResult {
	// Do not forward upstream bodies or exception text that could include credentials or bytes.
	const message =
		error instanceof Error ? error.message : "Transfer bridge failed";
	const safe =
		new Set([
			"Platform admin required for site transfer. The calling credential must carry platform:admin or a platform-admin role; ordinary MCP admin scopes do not qualify. Eligible humans can use tedix login --scope-profile platform-admin and explicitly approve Platform administration. Tedis require an existing platform_admin capability profile through trusted delegation.",
			"Transfer bridge requires platform storage and CMS_DISPATCH",
			"Distinct valid source and target slugs required",
			"Invalid operation ID",
			"Invalid file declaration",
			"Invalid or oversized file declaration",
			"Source and target must be active sites owned by the same organization",
			"Source and target Emdash service PATs required",
			"Verified human transfer identities required",
			"Invalid Emdash transfer response",
			"Missing or invalid file integrity headers",
			"File size mismatch or limit exceeded",
			"File ETag mismatch",
			"Empty file response",
			"File exceeded declared size",
			"File truncated",
			"File SHA-256 mismatch",
			"Source export is not complete",
			"Invalid export manifest",
			"Invalid export manifest file index",
			"Invalid import operation response",
			"Target import does not match source export or is past upload phase",
			"Invalid page limit",
			"Invalid cursor",
			"Invalid missing-file page",
			"Upload confirmation mismatch",
		]).has(message) ||
		/^Emdash transfer request failed \([1-5][0-9]{2}\)$/.test(message);
	return {
		content: [
			{
				type: "text",
				text: `[TRANSFER_BRIDGE_ERROR] ${safe ? message : "Transfer bridge failed"}`,
			},
		],
		isError: true,
	};
}
