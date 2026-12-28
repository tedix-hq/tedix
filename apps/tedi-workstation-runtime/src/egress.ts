/**
 * Default-deny egress enforcement for workstation sandbox containers.
 *
 * `WorkstationOutbound` calls this handler for intercepted requests. The
 * Tedi edge passes host policy under Tedix-private params (`tedixAllowedHosts`
 * / `tedixDeniedHosts`). Retired public parameter names fail closed.
 */

import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { trimmedString } from "@tedix/worker-kit/text";
import {
	auditEgressDecision,
	EGRESS_LOG_PREFIX,
	logDecision,
	observeUpstreamFailure,
} from "./egress-audit";
import { egressDecisionForRequest } from "./egress-decision";
import {
	egressParams,
	type WorkstationEgressEventParams,
	type WorkstationProxyEgressRoute,
} from "./egress-params";
import { matchedInjectedHeaders } from "./egress-policy";
import type {
	EgressDecision,
	MatchedEgressRoute,
	WorkstationEgressContext,
	WorkstationEgressEnv,
	WorkstationRouteBroker,
} from "./egress-types";

const WORKSTATION_EGRESS_TRACE_HEADER = "x-tedix-workstation-trace-id";
const PROXY_ROUTE_BROKER_BINDINGS = {
	"workstation-egress-proxy": "WORKSTATION_EGRESS_PROXY",
} as const;

function blockedResponse(decision: EgressDecision): Response {
	return new Response(`Egress blocked: ${decision.error ?? "Blocked host"}`, {
		status: 403,
	});
}

function brokerResultDecision(
	decision: EgressDecision,
	result:
		| { kind: "allow"; status: number }
		| { error?: string; kind: "deny"; reason: string; status?: number },
): EgressDecision {
	return {
		...decision,
		...(result.kind === "deny" && result.error
			? { brokerError: result.error }
			: {}),
		...(result.status ? { brokerStatus: result.status } : {}),
		decision: result.kind === "allow" ? "allow" : "deny",
		reason: result.kind === "allow" ? decision.reason : result.reason,
	};
}

function routeBrokerStatusReason(status: number): string {
	if (status === 403) return "route_broker_denied";
	if (status === 501) return "route_broker_unimplemented";
	if (status >= 500) return "route_broker_failed";
	return "route_broker_status";
}

function requestScopedEgressParams(
	request: Request,
	value: unknown,
): WorkstationEgressEventParams {
	const params = egressParams(value);
	return {
		...params,
		traceId:
			trimmedString(request.headers.get(WORKSTATION_EGRESS_TRACE_HEADER)) ??
			params.traceId,
	};
}

function requestWithInjectedHeaders(
	request: Request,
	host: string,
	params: WorkstationEgressEventParams,
): Request {
	const rules = matchedInjectedHeaders(host, params);
	if (rules.length === 0) return request;
	const headers = new Headers(request.headers);
	for (const rule of rules) {
		headers.set(rule.header, rule.value);
	}
	return new Request(request, { headers });
}

function routeBrokerForRef(
	env: WorkstationEgressEnv | undefined,
	route: MatchedEgressRoute | undefined,
): WorkstationRouteBroker | null {
	if (!env || !route) return null;
	const bindingName =
		PROXY_ROUTE_BROKER_BINDINGS[
			route.ref as keyof typeof PROXY_ROUTE_BROKER_BINDINGS
		];
	if (!bindingName) return null;
	return env[bindingName] ?? null;
}

function routeForDecision(
	params: WorkstationEgressEventParams,
	decision: EgressDecision,
): WorkstationProxyEgressRoute | null {
	if (!decision.route) return null;
	return (
		params.proxyRoutes?.find(
			(route) =>
				route.id === decision.route?.id &&
				route.proxyRef === decision.route.ref,
		) ?? null
	);
}

function requestForRouteBroker(
	request: Request,
	decision: EgressDecision,
	params: WorkstationEgressEventParams,
): Request {
	if (!decision.route) return request;
	const headers = new Headers(request.headers);
	for (const name of [...headers.keys()]) {
		if (name.toLowerCase().startsWith("x-tedix-workstation-egress-"))
			headers.delete(name);
	}
	headers.set("X-Tedix-Workstation-Egress-Route-Id", decision.route.id);
	headers.set("X-Tedix-Workstation-Egress-Route-Ref", decision.route.ref);
	headers.set("X-Tedix-Workstation-Egress-Route-Type", decision.route.type);
	const route = routeForDecision(params, decision);
	if (route) {
		headers.set(
			"X-Tedix-Workstation-Egress-Credential-Provider",
			route.credentialProvider,
		);
		if (
			route.credentialProvider === "artifacts_token" &&
			route.artifactsRepositoryPath
		) {
			headers.set(
				"X-Tedix-Workstation-Egress-Artifacts-Repository-Path",
				route.artifactsRepositoryPath,
			);
		} else if (
			route.credentialProvider === "github_app" &&
			route.githubRepository &&
			route.githubRepositoryId &&
			route.githubInstallationId
		) {
			headers.set(
				"X-Tedix-Workstation-Egress-GitHub-Repository",
				route.githubRepository,
			);
			headers.set(
				"X-Tedix-Workstation-Egress-GitHub-Repository-Id",
				String(route.githubRepositoryId),
			);
			headers.set(
				"X-Tedix-Workstation-Egress-GitHub-Installation-Id",
				String(route.githubInstallationId),
			);
		}
	}
	for (const [header, value] of [
		["X-Tedix-Workstation-Egress-Attempt-Id", params.attemptId],
		["X-Tedix-Workstation-Egress-Organization-Id", params.organizationId],
		["X-Tedix-Workstation-Egress-Tedi-Id", params.tediId],
		["X-Tedix-Workstation-Egress-Lease-Id", params.leaseId],
		["X-Tedix-Workstation-Egress-Workstation-Id", params.workstationId],
		["X-Tedix-Workstation-Egress-Work-Item-Id", params.workItemId],
	] as const) {
		const normalized = trimmedString(value);
		if (normalized) headers.set(header, normalized);
	}
	if (
		route &&
		"hosts" in route &&
		Array.isArray(route.hosts) &&
		route.hosts.length > 0
	) {
		headers.set(
			"X-Tedix-Workstation-Egress-Route-Hosts",
			JSON.stringify(route.hosts),
		);
	}
	if (
		route &&
		"ports" in route &&
		Array.isArray(route.ports) &&
		route.ports.length > 0
	) {
		headers.set(
			"X-Tedix-Workstation-Egress-Route-Ports",
			JSON.stringify(route.ports),
		);
	}
	return new Request(request, { headers, redirect: "manual" });
}

/**
 * SSRF guard for the catch-all outbound handler.
 *
 * Returns a 403 `Response` when the destination is a private/loopback/
 * link-local address, a cloud metadata endpoint, or an internal Tedix
 * service, otherwise `null` (the caller forwards the request). Workstation
 * containers may legitimately speak plain HTTP to allow-listed origins, so
 * `allowHttp` is enabled — the private-range, metadata, and internal-host
 * checks still run for both protocols.
 *
 * Every decision emits a structured `[workstation-egress]` log line. The
 * container outbound handler also records a durable runtime event when it has
 * API service-binding context.
 * @internal
 */
export function validateOutboundRequest(request: Request): Response | null {
	const decision = egressDecisionForRequest(request);
	logDecision(decision);
	return decision.decision === "deny" ? blockedResponse(decision) : null;
}

/**
 * Catch-all outbound handler. Every intercepted outbound request lands here,
 * is host-policy and SSRF validated, then forwarded to the real internet via
 * the Worker's own `fetch` (the container itself has no internet route when
 * `enableInternet = false`).
 */
export async function outboundEgressHandler(
	request: Request,
	env?: WorkstationEgressEnv,
	ctx?: WorkstationEgressContext,
): Promise<Response> {
	const params = requestScopedEgressParams(request, ctx?.params);
	const decision = egressDecisionForRequest(request, params, {
		routeBrokerAvailable: (route) => routeBrokerForRef(env, route) !== null,
	});
	const forwarded = requestWithInjectedHeaders(request, decision.host, params);
	if (decision.decision === "deny" || !decision.route) {
		auditEgressDecision(decision, env, ctx, params);
		if (decision.decision === "deny") return blockedResponse(decision);
		const response = await fetch(forwarded);
		observeUpstreamFailure(response, forwarded, decision, env, ctx, params);
		return response;
	}
	const broker = routeBrokerForRef(env, decision.route);
	if (!broker) {
		const unavailableDecision = brokerResultDecision(decision, {
			kind: "deny",
			reason: "route_broker_unavailable",
		});
		auditEgressDecision(unavailableDecision, env, ctx, params);
		return blockedResponse(unavailableDecision);
	}
	try {
		const response = await broker.fetch(
			requestForRouteBroker(forwarded, decision, params),
		);
		const brokerDecision = brokerResultDecision(
			decision,
			response.status >= 400
				? {
						kind: "deny",
						reason: routeBrokerStatusReason(response.status),
						status: response.status,
					}
				: { kind: "allow", status: response.status },
		);
		auditEgressDecision(brokerDecision, env, ctx, params);
		return response;
	} catch (error) {
		const exception = exceptionTopology(error);
		console.warn(`${EGRESS_LOG_PREFIX} route_broker=failed`, {
			route: decision.route,
			exception,
		});
		const failedDecision = brokerResultDecision(decision, {
			error: exception.type,
			kind: "deny",
			reason: "route_broker_failed",
		});
		auditEgressDecision(failedDecision, env, ctx, params);
		return new Response("Egress route failed", { status: 502 });
	}
}
