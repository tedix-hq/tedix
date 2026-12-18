import type {
	WorkstationEgressEventParams,
	WorkstationInjectedHeader,
} from "./egress-params";
import type { EgressDecision, MatchedEgressRoute } from "./egress-types";

export type EgressDecisionOptions = {
	routeBrokerAvailable?: (route: MatchedEgressRoute) => boolean;
};

function cleanHostPattern(value: string): string {
	return value.trim().toLowerCase();
}

function simpleGlobMatch(pattern: string, host: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`, "i").test(host);
}

export function hostMatches(
	patterns: readonly string[] | undefined,
	host: string,
) {
	if (!patterns?.length) return false;
	return patterns
		.map(cleanHostPattern)
		.filter(Boolean)
		.some((pattern) => pattern === host || simpleGlobMatch(pattern, host));
}

function portMatches(
	ports: readonly number[] | undefined,
	port: number | null,
) {
	return !ports?.length || (port !== null && ports.includes(port));
}

// tedi.club is retired as a deploy target but Tedix still owns the zone and
// its proxied wildcard DNS, so it stays in this deny list — removing a host
// here grants egress rather than revoking it.
//
// Not a copy of @tedix/ssrf-guard: a matching GitHub proxy route can override
// a `validateUrl` denial. These hosts must never be routable through that
// override, even when a trusted caller opts into Tedix-host access.
function isHardBlockedRouteHost(host: string): boolean {
	return (
		host === "localhost" ||
		host === "metadata.google.internal" ||
		host === "api.tedix.dev" ||
		host === "api.tedi.club" ||
		host === "api.tedix.tech" ||
		host === "mcp.tedix.dev" ||
		host === "mcp.tedi.club" ||
		host === "mcp.tedix.tech" ||
		host === "tedix.dev" ||
		host === "tedi.club" ||
		host.endsWith(".tedix.dev") ||
		host.endsWith(".tedi.club") ||
		// Dev tunnel zone (subdomains only — the tedix.tech apex is an
		// external site, not a Tedix service)
		host.endsWith(".tedix.tech") ||
		host === "169.254.169.254" ||
		host === "0.0.0.0" ||
		host === "2130706433" ||
		host.startsWith("127.") ||
		host === "::1"
	);
}

function matchedEgressRoute(
	host: string,
	port: number | null,
	policy?: WorkstationEgressEventParams,
): MatchedEgressRoute | null {
	if (isHardBlockedRouteHost(host)) return null;
	for (const route of policy?.proxyRoutes ?? []) {
		if (!hostMatches(route.hosts, host) || !portMatches(route.ports, port)) {
			continue;
		}
		return {
			id: route.id,
			ref: route.proxyRef,
			type: "proxy",
		};
	}
	return null;
}

export function matchedInjectedHeaders(
	host: string,
	policy?: WorkstationEgressEventParams,
): WorkstationInjectedHeader[] {
	return (policy?.injectedHeaders ?? []).filter((rule) =>
		hostMatches(rule.hosts, host),
	);
}

export function policyDecision(
	host: string,
	port: number | null,
	policy?: WorkstationEgressEventParams,
	options: EgressDecisionOptions = {},
): Pick<EgressDecision, "decision" | "reason" | "route"> | null {
	if (policy?.invalidPolicyReason) {
		return { decision: "deny", reason: policy.invalidPolicyReason };
	}
	if (hostMatches(policy?.deniedHosts, host)) {
		return { decision: "deny", reason: "blocked_host" };
	}

	const route = matchedEgressRoute(host, port, policy);
	if (route) {
		const routeAvailable = options.routeBrokerAvailable?.(route) === true;
		if (routeAvailable) {
			return { decision: "allow", reason: "proxy_route", route };
		}
		return { decision: "deny", reason: "proxy_route_unavailable", route };
	}
	if (hostMatches(policy?.proxyRequiredHosts, host)) {
		return { decision: "deny", reason: "proxy_route_required" };
	}

	const allowedHosts = policy?.allowedHosts
		?.map(cleanHostPattern)
		.filter(Boolean);
	if (!allowedHosts || allowedHosts.length === 0) return null;
	if (!hostMatches(allowedHosts, host)) {
		return { decision: "deny", reason: "blocked_host" };
	}
	const missingInjection = policy?.headerInjectionFailures?.find((rule) =>
		hostMatches(rule.hosts, host),
	);
	if (missingInjection) {
		return { decision: "deny", reason: missingInjection.reason };
	}
	return null;
}
