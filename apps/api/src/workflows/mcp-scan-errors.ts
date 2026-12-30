import type { HealthStatus } from "@tedix/db/schema/catalog";
import type { ErrorClass } from "@tedix/db/schema/catalog-sync";
import type { AppScanFailure } from "@tedix/api-contract/schemas/app-tools";

export function scanFailureReason(
	errorClass: ErrorClass | undefined,
): AppScanFailure {
	switch (errorClass) {
		case "auth":
			return "sign-in needed";
		case "timeout":
			return "timed out";
		case "dns":
		case "tls":
		case "waf":
		case "transport":
			return "unreachable";
		case "protocol":
			return "invalid answer";
		default:
			return "internal";
	}
}

/**
 * Classify error code from MCP client result
 */
export function classifyErrorCode(
	errorCode: string | undefined,
	httpStatus?: number,
): ErrorClass {
	switch (errorCode) {
		case "HTTP_ERROR":
			if (httpStatus === 401 || httpStatus === 403) return "auth";
			if (httpStatus === 408) return "timeout";
			return httpStatus === 429 ||
				(httpStatus !== undefined && httpStatus >= 500)
				? "transport"
				: "protocol";
		case "INVALID_RESPONSE":
			return "protocol";
		case "TIMEOUT":
			return "timeout";
		case "DNS":
			return "dns";
		case "TLS":
			return "tls";
		case "AUTH_REQUIRED":
			return "auth";
		case "WAF_BLOCKED":
			return "waf";
		case "CONNECTION_REFUSED":
		case "BLOCKED":
			return "waf";
		case "INVALID_URL":
		case "UNSUPPORTED_TRANSPORT":
		case "INVALID_PROTOCOL":
			return "protocol";
		default:
			return "unknown";
	}
}

/**
 * Get health status from error class
 */
export function getStatusFromErrorClass(errorClass: ErrorClass): HealthStatus {
	switch (errorClass) {
		case "auth":
			return "requires_auth";
		case "waf":
			return "blocked";
		case "transport":
			return "unhealthy";
		case "protocol":
			return "unsupported";
		default:
			return "unhealthy";
	}
}

/**
 * Classify error type for debugging and analytics
 */
export function classifyError(
	error: unknown,
):
	| "timeout"
	| "dns"
	| "tls"
	| "auth"
	| "waf"
	| "transport"
	| "protocol"
	| "unknown" {
	if (error instanceof SyntaxError) return "protocol";
	if (
		error instanceof Error &&
		["TimeoutError", "AbortError"].includes(error.name)
	)
		return "timeout";
	const msg =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "";
	const lower = msg.toLowerCase();
	if (
		/invalid (json|response)|unexpected token|json parse|malformed response/i.test(
			msg,
		)
	)
		return "protocol";

	if (
		lower.includes("timeout") ||
		lower.includes("timed out") ||
		msg.includes("ETIMEDOUT") ||
		msg.includes("aborted")
	) {
		return "timeout";
	}
	if (
		msg.includes("ENOTFOUND") ||
		msg.includes("DNS") ||
		msg.includes("getaddrinfo")
	) {
		return "dns";
	}
	if (
		msg.includes("certificate") ||
		msg.includes("TLS") ||
		msg.includes("SSL") ||
		msg.includes("CERT")
	) {
		return "tls";
	}
	if (
		lower.includes("cloudflare") ||
		lower.includes("cloudfront") ||
		lower.includes("akamai") ||
		lower.includes("captcha") ||
		lower.includes("bot") ||
		lower.includes("attention required") ||
		lower.includes("access denied") ||
		lower.includes("forbidden") ||
		lower.includes("blocked") ||
		lower.includes("ip allowlist") ||
		lower.includes("ip whitelist")
	) {
		return "waf";
	}
	if (
		msg.includes("401") ||
		msg.includes("403") ||
		lower.includes("unauthorized")
	) {
		return "auth";
	}
	if (
		/transport|ECONNREFUSED|ECONNRESET|fetch failed|network error/i.test(msg)
	) {
		return "transport";
	}
	return "unknown";
}
