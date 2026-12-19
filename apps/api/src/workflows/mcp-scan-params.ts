/**
 * Bounds for MCP scan workflow payloads.
 *
 * Step output is capped at 1 MiB and each scan batch step times out after
 * 5 minutes, so an unbounded limit, target list or per-scan timeout can make
 * every run fail or retry. The daily cron requests 200 backlog apps.
 */
export const MCP_SCAN_MAX_LIMIT = 200;
export const MCP_SCAN_MAX_TARGETS = 100;
export const MCP_SCAN_MAX_TIMEOUT_MS = 60_000;

export interface McpScanPayload {
	limit?: number;
	maxAgeHours?: number;
	timeout?: number;
	catalogAppIds?: string[];
	catalogAppSlugs?: string[];
}

function clampNumber(
	value: number | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	const n =
		typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return Math.min(max, Math.max(min, Math.floor(n)));
}

function capList(list: string[] | undefined): string[] | undefined {
	return Array.isArray(list) ? list.slice(0, MCP_SCAN_MAX_TARGETS) : undefined;
}

export function clampMcpScanParams(payload: McpScanPayload) {
	return {
		limit: clampNumber(payload.limit, 25, 1, MCP_SCAN_MAX_LIMIT),
		maxAgeHours: clampNumber(
			payload.maxAgeHours,
			24,
			1,
			Number.MAX_SAFE_INTEGER,
		),
		timeout: clampNumber(
			payload.timeout,
			30_000,
			1_000,
			MCP_SCAN_MAX_TIMEOUT_MS,
		),
		catalogAppIds: capList(payload.catalogAppIds),
		catalogAppSlugs: capList(payload.catalogAppSlugs),
	};
}
