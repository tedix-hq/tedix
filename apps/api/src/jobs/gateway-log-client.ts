const CF_API_BASE = "https://api.cloudflare.com/client/v4";

/** 50 rows/page is the observed max `per_page` for the Logs API. */
export const PER_PAGE = 50;

/** One stalled page must fail the read instead of holding the cron. */
export const GATEWAY_LOG_PAGE_TIMEOUT_MS = 15_000;

export interface AiGatewayLogRow {
	path?: string;
	request_type?: string;
	authentication?: boolean;
	id: string;
	created_at: string;
	provider: string;
	model: string;
	success: boolean;
	cached: boolean;
	cost: number | null;
	tokens_in: number | null;
	tokens_out: number | null;
	usage_metadata?: {
		input_tokens?: number;
		output_tokens?: number;
		input_cached_tokens?: number | null;
		input_cache_creation_tokens?: number | null;
		reasoning_tokens?: number | null;
		output_reasoning_tokens?: number | null;
		total_tokens?: number;
	} | null;
	metadata?: Record<string, unknown> | null;
}

export interface AiGatewayLogsResponse {
	success: boolean;
	errors?: Array<{ code: number; message: string }>;
	result: AiGatewayLogRow[];
	result_info?: { total_count?: number };
}

interface GatewayLogCredentials {
	CF_ACCOUNT_ID: string;
	CF_AI_GATEWAY_TOKEN: string;
}

function authHeaders(env: GatewayLogCredentials): HeadersInit {
	return { Authorization: `Bearer ${env.CF_AI_GATEWAY_TOKEN}` };
}

export async function fetchLogsPage(
	env: GatewayLogCredentials,
	gatewayId: string,
	page: number,
	sinceIso: string,
): Promise<AiGatewayLogsResponse> {
	const query = new URLSearchParams({
		page: String(page),
		per_page: String(PER_PAGE),
		order_by: "created_at",
		order_by_direction: "asc",
		filters: JSON.stringify([
			{ key: "created_at", operator: "gt", value: [sinceIso] },
		]),
	});
	const res = await fetch(
		`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/ai-gateway/gateways/${gatewayId}/logs?${query.toString()}`,
		{
			headers: authHeaders(env),
			signal: AbortSignal.timeout(GATEWAY_LOG_PAGE_TIMEOUT_MS),
		},
	);
	if (!res.ok)
		throw new Error(
			`AI Gateway logs fetch failed for ${gatewayId} page ${page}: HTTP ${res.status}`,
		);
	const body = (await res.json()) as AiGatewayLogsResponse;
	if (!body.success) {
		const detail = body.errors
			?.map((e) => `${e.code}: ${e.message}`)
			.join("; ");
		throw new Error(
			`AI Gateway logs fetch failed for ${gatewayId} page ${page}: ${detail || "unsuccessful response"}`,
		);
	}
	return body;
}
