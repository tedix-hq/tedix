import { validateUrl } from "@tedix/ssrf-guard";
import type { WorkstationEgressEventParams } from "./egress-params";
import {
	matchedInjectedHeaders,
	policyDecision,
	type EgressDecisionOptions,
} from "./egress-policy";
import type { EgressDecision } from "./egress-types";

/** Map a validateUrl() message to a stable, greppable reason code. */
function reasonCode(error: string): string {
	switch (error) {
		case "Cannot connect to private networks":
			return "private_network";
		case "Cannot connect to internal services":
			return "internal_service";
		case "Blocked host":
			return "blocked_host";
		case "URL must use HTTPS":
		case "URL must use HTTP(S)":
			return "protocol";
		case "Invalid URL":
			return "invalid_url";
		default:
			return "blocked";
	}
}

/** Best-effort hostname for the log line; never throws. */
function hostOf(rawUrl: string): string {
	try {
		return new URL(rawUrl).hostname.toLowerCase() || "unknown";
	} catch {
		return "unparseable";
	}
}

function protocolOf(rawUrl: string): string {
	try {
		return (
			new URL(rawUrl).protocol.replace(/:$/, "").toLowerCase() || "unknown"
		);
	} catch {
		return "unknown";
	}
}

function portOf(rawUrl: string): number | null {
	try {
		const url = new URL(rawUrl);
		if (url.port) return Number(url.port);
		if (url.protocol === "http:") return 80;
		if (url.protocol === "https:") return 443;
		return null;
	} catch {
		return null;
	}
}

function methodOf(method: string): string {
	const value = method.trim().toUpperCase();
	return /^[A-Z]+$/.test(value) ? value.slice(0, 16) : "UNKNOWN";
}

export function egressDecisionForRequest(
	request: Request,
	policy?: WorkstationEgressEventParams,
	options: EgressDecisionOptions = {},
): EgressDecision {
	const error = validateUrl(request.url, { allowHttp: true });
	const host = hostOf(request.url);
	const port = portOf(request.url);
	const base = {
		host,
		method: methodOf(request.method),
		protocol: protocolOf(request.url),
	};
	if (!error) {
		const policyResult = policyDecision(host, port, policy, options);
		if (policyResult) return { ...base, ...policyResult };
	} else {
		const policyResult = policyDecision(host, port, policy, options);
		if (policyResult?.route) return { ...base, ...policyResult };
	}
	const injectedHeaderCount =
		!error && policy ? matchedInjectedHeaders(host, policy).length : 0;
	return {
		decision: error ? "deny" : "allow",
		error: error ?? undefined,
		...(injectedHeaderCount > 0 ? { injectedHeaderCount } : {}),
		...base,
		reason: error ? reasonCode(error) : "ok",
	};
}
