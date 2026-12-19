import type { HealthStatus } from "@tedix/db/schema/catalog";
import type { ErrorClass } from "@tedix/db/schema/catalog-sync";

/**
 * Classify error code from MCP client result
 */
export function classifyErrorCode(errorCode: string | undefined): ErrorClass {
	switch (errorCode) {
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
	const msg = error instanceof Error ? error.message : String(error);
	const lower = msg.toLowerCase();

	if (
		msg.includes("timeout") ||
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
	if (msg.includes("transport")) {
		return "transport";
	}
	return "unknown";
}
