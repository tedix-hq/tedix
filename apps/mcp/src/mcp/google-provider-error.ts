/** Only Google's official MCP service hosts select this provider adapter. */
export function isGoogleMcp(url: string): boolean {
	try {
		return /^[a-z][a-z0-9-]*mcp\.googleapis\.com$/.test(new URL(url).hostname);
	} catch {
		return false;
	}
}

export type GoogleMcpStage =
	| "discover"
	| "initialize"
	| "list_tools"
	| "call"
	| "connect";

const ALLOWED_STAGES = new Set<GoogleMcpStage>([
	"discover",
	"initialize",
	"list_tools",
	"call",
	"connect",
]);

const WWW_AUTH_REASONS = new Set([
	"invalid_token",
	"insufficient_scope",
	"invalid_request",
]);

const ERROR_INFO_REASONS = new Set([
	"ACCESS_TOKEN_EXPIRED",
	"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
	"ACCESS_TOKEN_TYPE_UNSUPPORTED",
	"ACCOUNT_DISABLED",
	"API_KEY_INVALID",
	"AUTH_ERROR",
	"CONSUMER_INVALID",
	"IAM_PERMISSION_DENIED",
	"RATE_LIMIT_EXCEEDED",
	"RESOURCE_PROJECT_INVALID",
	"SERVICE_DISABLED",
	"USER_PROJECT_DENIED",
]);

const REASONS: Record<string, string> = {
	UNAUTHENTICATED:
		"Google could not authenticate the connection. Reconnect the account.",
	PERMISSION_DENIED:
		"Google denied access. Check the account permissions and consent.",
	RESOURCE_EXHAUSTED:
		"Google is rate limiting requests or its quota is exhausted.",
	INVALID_ARGUMENT: "Google rejected the request parameters.",
	NOT_FOUND: "Google could not find the requested resource.",
	INTERNAL: "Google encountered an internal server error.",
	UNAVAILABLE: "Google is temporarily unavailable.",
	DEADLINE_EXCEEDED: "Google did not respond in time.",
};

/** Map an outbound JSON-RPC request body to a closed, sanitized stage name. */
export function googleMcpStageFromRequestBody(
	body: unknown,
): GoogleMcpStage | undefined {
	if (typeof body !== "string" || !body) return undefined;
	try {
		const parsed = JSON.parse(body) as { method?: unknown };
		switch (parsed?.method) {
			case "server/discover":
				return "discover";
			case "initialize":
			case "notifications/initialized":
				return "initialize";
			case "tools/list":
				return "list_tools";
			case "tools/call":
				return "call";
			default:
				return undefined;
		}
	} catch {
		return undefined;
	}
}

/** Extract only an allowlisted RFC 6750 Bearer error token from WWW-Authenticate. */
export function extractGoogleWwwAuthenticateReason(
	header: string | null | undefined,
): string | undefined {
	if (!header) return undefined;
	const match = /(?:^|[,\s])error=(?:"([^"]+)"|([A-Za-z0-9_.-]+))/i.exec(
		header,
	);
	const candidate = (match?.[1] ?? match?.[2])?.trim();
	return candidate && WWW_AUTH_REASONS.has(candidate) ? candidate : undefined;
}

function allowlistedReason(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return ERROR_INFO_REASONS.has(value) || WWW_AUTH_REASONS.has(value)
		? value
		: undefined;
}

/** Never echo provider messages, response bodies, URLs, or arbitrary codes. */
export function googleProviderFailure(
	value: unknown,
	readOnly: boolean,
	options?: {
		stage?: GoogleMcpStage;
		wwwAuthenticate?: string | null;
	},
) {
	const record =
		value && typeof value === "object"
			? (value as Record<string, unknown>)
			: {};
	let detail = record;
	let providerStatus: number | undefined;
	let providerCode: string | undefined;
	let providerReason: string | undefined;
	for (let depth = 0; depth < 4; depth++) {
		for (const candidate of [detail.code, detail.statusCode, detail.status]) {
			if (
				typeof candidate === "number" &&
				Number.isInteger(candidate) &&
				candidate >= 400 &&
				candidate <= 599
			)
				providerStatus = candidate;
			if (typeof candidate === "string" && Object.hasOwn(REASONS, candidate))
				providerCode = candidate;
		}
		if (!providerReason) {
			providerReason = allowlistedReason(detail.reason);
		}
		if (!providerReason && Array.isArray(detail.details)) {
			for (const entry of detail.details) {
				if (entry && typeof entry === "object") {
					const found = allowlistedReason(
						(entry as Record<string, unknown>).reason,
					);
					if (found) {
						providerReason = found;
						break;
					}
				}
			}
		}
		let nested = detail.error ?? detail.data;
		if (typeof nested === "string") {
			try {
				nested = JSON.parse(nested);
			} catch {
				break;
			}
		}
		if (!nested || typeof nested !== "object") break;
		detail = nested as Record<string, unknown>;
	}
	if (!providerReason) {
		providerReason = extractGoogleWwwAuthenticateReason(
			options?.wwwAuthenticate,
		);
	}
	const providerStage =
		options?.stage && ALLOWED_STAGES.has(options.stage)
			? options.stage
			: undefined;
	const transient =
		providerStatus === 429 ||
		(providerStatus !== undefined && providerStatus >= 500);
	const retrySafe = readOnly && transient;
	const reason = providerCode
		? REASONS[providerCode]
		: providerStatus === 401
			? REASONS.UNAUTHENTICATED
			: providerStatus === 403
				? REASONS.PERMISSION_DENIED
				: providerStatus === 429
					? REASONS.RESOURCE_EXHAUSTED
					: providerStatus !== undefined && providerStatus >= 500
						? REASONS.UNAVAILABLE
						: record.code === -32603
							? "Google's connector reported an internal error without a detailed reason."
							: "Google rejected the connector request without a detailed reason.";
	const detailParts = [
		`Provider status: ${providerStatus ?? "unknown"}`,
		`code: ${providerCode ?? (typeof record.code === "number" && Number.isInteger(record.code) ? record.code : "unknown")}`,
		...(providerReason ? [`reason: ${providerReason}`] : []),
		...(providerStage ? [`stage: ${providerStage}`] : []),
	];
	return {
		status: providerStatus ?? 502,
		providerStatus,
		providerCode,
		providerReason,
		providerStage,
		retrySafe,
		error: `${reason} ${detailParts.join("; ")}. ${retrySafe ? "Safe to retry this read after backoff." : readOnly ? "Automatic retry is unavailable without a transient provider status." : "Do not automatically retry: the write may have taken effect. Check its result first."}`,
	};
}
