import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { trimmedString } from "@tedix/worker-kit/text";
import {
	type WorkstationEgressEventParams,
	type WorkstationEgressLoggingMode,
} from "./egress-params";
import { hostMatches, matchedInjectedHeaders } from "./egress-policy";
import type {
	EgressDecision,
	WorkstationEgressContext,
	WorkstationEgressEnv,
} from "./egress-types";
import { WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION } from "./event-shape";

/**
 * Stable, greppable prefix for workstation egress decisions. Durable runtime
 * events are emitted when the API service binding and tedi/org context are
 * available, but logs remain the lowest-level fallback. Format:
 *
 *   [workstation-egress] decision=allow|deny host=<host> reason=<code>
 *
 * `reason` codes are stable snake_case tokens (not free text) so they can be
 * counted/grepped directly: private_network, internal_service, blocked_host,
 * protocol, invalid_url, ok.
 */
export const EGRESS_LOG_PREFIX = "[workstation-egress]";

function shouldLogDecision(
	decision: EgressDecision,
	mode: WorkstationEgressLoggingMode,
): boolean {
	return mode === "all" || decision.decision === "deny";
}

export function logDecision(
	decision: EgressDecision,
	mode: WorkstationEgressLoggingMode = "all",
): void {
	if (!shouldLogDecision(decision, mode)) return;
	const message = `${EGRESS_LOG_PREFIX} decision=${decision.decision} host=${decision.host} reason=${decision.reason}`;
	if (decision.decision === "deny") {
		console.warn(message);
		return;
	}
	console.log(message);
}

function egressEventPayload(
	decision: EgressDecision,
	ctx: WorkstationEgressContext,
	params: WorkstationEgressEventParams,
): Record<string, unknown> {
	const injectedHeaders =
		decision.decision === "allow"
			? matchedInjectedHeaders(decision.host, params).map((rule) => ({
					header: rule.header,
					secretRef: trimmedString(rule.secretRef) ?? null,
				}))
			: [];
	const blockedHeaderInjections =
		decision.decision === "deny"
			? (params.headerInjectionFailures ?? [])
					.filter((rule) => hostMatches(rule.hosts, decision.host))
					.map((rule) => ({
						header: rule.header,
						reason: rule.reason,
						secretRef: trimmedString(rule.secretRef) ?? null,
					}))
			: [];
	return {
		adapter: "cloudflare-sandbox-workstation",
		...(blockedHeaderInjections.length > 0 ? { blockedHeaderInjections } : {}),
		className: ctx.className,
		containerId: ctx.containerId,
		decision: decision.decision,
		...(decision.route
			? {
					egressRoute: {
						id: decision.route.id,
						ref: decision.route.ref,
						type: decision.route.type,
					},
				}
			: {}),
		host: decision.host,
		...(decision.brokerError ? { brokerError: decision.brokerError } : {}),
		...(decision.brokerStatus ? { brokerStatus: decision.brokerStatus } : {}),
		...(injectedHeaders.length > 0 ? { injectedHeaders } : {}),
		kernelRunId: trimmedString(params.kernelRunId) ?? null,
		leaseId: trimmedString(params.leaseId) ?? null,
		loggingMode: params.loggingMode ?? "all",
		method: decision.method,
		profileId: trimmedString(params.profileId) ?? null,
		protocol: decision.protocol,
		reason: decision.reason,
		...(decision.injectedHeaderCount
			? { injectedHeaderCount: decision.injectedHeaderCount }
			: {}),
		traceBundleId: trimmedString(params.traceBundleId) ?? null,
		traceId: trimmedString(params.traceId) ?? null,
		workstationId: trimmedString(params.workstationId) ?? null,
		workItemId: trimmedString(params.workItemId) ?? null,
	};
}

type UpstreamFailure = {
	upstreamStatus: number;
	authorizationHeaderPresent: boolean;
	responseHeaders: Record<string, string>;
};

function upstreamFailure(
	response: Response,
	request: Request,
): UpstreamFailure {
	const responseHeaders: Record<string, string> = {};
	const retry = response.headers.get("retry-after");
	if (
		retry &&
		(/^\d{1,6}$/.test(retry) ||
			(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
				retry,
			) &&
				new Date(retry).toUTCString() === retry))
	)
		responseHeaders["retry-after"] = retry;
	const server = response.headers.get("server")?.toLowerCase();
	if (server === "github.com" || server === "cloudflare")
		responseHeaders.server = server;
	const githubId = response.headers.get("x-github-request-id");
	if (githubId && /^[0-9A-F]{4,8}(?::[0-9A-F]{4,12}){3,5}$/i.test(githubId))
		responseHeaders["x-github-request-id"] = githubId;
	const ray = response.headers.get("cf-ray");
	if (ray && /^[0-9a-f]{16}-[A-Z]{3}$/i.test(ray))
		responseHeaders["cf-ray"] = ray;
	for (const name of [
		"x-ratelimit-limit",
		"x-ratelimit-remaining",
		"x-ratelimit-reset",
	]) {
		const value = response.headers.get(name);
		if (value && /^\d{1,12}$/.test(value)) responseHeaders[name] = value;
	}
	return {
		upstreamStatus: response.status,
		authorizationHeaderPresent: request.headers.has("authorization"),
		responseHeaders,
	};
}

export function observeUpstreamFailure(
	response: Response,
	request: Request,
	decision: EgressDecision,
	env: WorkstationEgressEnv | undefined,
	ctx: WorkstationEgressContext | undefined,
	params: WorkstationEgressEventParams,
): void {
	if (response.status < 400) return;
	const failure = upstreamFailure(response, request);
	const correlation: Record<string, string> = {};
	for (const key of [
		"leaseId",
		"tediId",
		"kernelRunId",
		"traceId",
		"workstationId",
		"workItemId",
	] as const) {
		const value = params[key];
		if (typeof value === "string" && /^[A-Za-z0-9_:.-]{1,256}$/.test(value))
			correlation[key] = value;
	}
	// An allowed request can receive a failed response. This is an observation,
	// not a policy denial, and must remain visible under deny_only logging.
	console.warn("[workstation-egress] upstream_response_failed", {
		decision: "allow",
		host: decision.host,
		method: decision.method,
		...correlation,
		...failure,
	});
	trackAuditWrite(
		recordEgressDecisionFailSoft(decision, env, ctx, params, failure),
	);
}

async function recordEgressDecision(
	decision: EgressDecision,
	env: WorkstationEgressEnv | undefined,
	ctx: WorkstationEgressContext | undefined,
	params: WorkstationEgressEventParams,
	failure?: UpstreamFailure,
): Promise<void> {
	if (!env?.API_SERVICE || !ctx) return;

	if (!failure && !shouldLogDecision(decision, params.loggingMode ?? "all"))
		return;
	const tediId = trimmedString(params.tediId) ?? trimmedString(ctx.containerId);
	const organizationId = trimmedString(params.organizationId);
	if (!tediId || !organizationId) return;

	const workstationId =
		trimmedString(params.workstationId) ?? trimmedString(ctx.containerId);
	const kernelRunId = trimmedString(params.kernelRunId);
	const traceBundleId = trimmedString(params.traceBundleId);
	const traceId = trimmedString(params.traceId);
	// 10s bound: the write is detached from the egress hot path (see
	// trackAuditWrite), so this only guards a hung service binding. A tight
	// inline bound is routinely exceeded by baseline service-binding latency
	// and aborts audit writes.
	await callRpc(
		"cognitiveRuntime/recordEvent",
		{
			id: crypto.randomUUID(),
			kind: `workstation.egress.${decision.decision}`,
			payload: {
				...egressEventPayload(decision, ctx, params),
				...(failure ? { outcome: "upstream_failed", ...failure } : {}),
			},
			...(kernelRunId ? { runId: kernelRunId } : {}),
			runtime: {
				backend: "custom",
				externalId: workstationId,
				metadata: {
					adapter: "cloudflare-sandbox-workstation",
					environment: trimmedString(env.ENVIRONMENT) ?? null,
					eventShapeVersion: WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION,
					kernelRunId: kernelRunId ?? null,
					profileId: trimmedString(params.profileId) ?? null,
					traceBundleId: traceBundleId ?? null,
					traceId: traceId ?? null,
					workstationId,
				},
			},
			tediId,
		},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: {
				Accept: "application/json",
				"X-Service-Binding": "true",
				"X-Tedix-Caller": "tedi-workstation-runtime",
				"X-Tedix-Org-Id": organizationId,
				"X-Tedix-Tedi-Id": tediId,
			},
			timeoutMs: 10_000,
		},
	);
}

async function recordEgressDecisionFailSoft(
	decision: EgressDecision,
	env: WorkstationEgressEnv | undefined,
	ctx: WorkstationEgressContext | undefined,
	params: WorkstationEgressEventParams,
	failure?: UpstreamFailure,
): Promise<void> {
	try {
		await recordEgressDecision(decision, env, ctx, params, failure);
	} catch (error) {
		console.warn(`${EGRESS_LOG_PREFIX} durable_event=failed`, {
			decision: decision.decision,
			host: decision.host,
			reason: decision.reason,
			exception: exceptionTopology(error),
		});
	}
}

// ── Detached audit writes ─────────────────────────────────────────────────────
// The durable egress audit write must not sit on the egress hot path: awaiting
// it made every container outbound request pay the service-binding round-trip
// (up to the timeout) before its response returned. The Sandbox runs in a
// Durable Object, where detached promises keep running after the request
// settles (no ExecutionContext.waitUntil is exposed by the SDK's outbound
// hook), so the write is tracked-and-detached. Audit stays best-effort by
// design — an eviction mid-write loses at most the in-flight events, the same
// contract the old inline fail-soft had.
const pendingAuditWrites = new Set<Promise<void>>();

function trackAuditWrite(write: Promise<void>): void {
	pendingAuditWrites.add(write);
	// recordEgressDecisionFailSoft never rejects; settle-cleanup only.
	void write.finally(() => pendingAuditWrites.delete(write));
}

export function auditEgressDecision(
	decision: EgressDecision,
	env: WorkstationEgressEnv | undefined,
	ctx: WorkstationEgressContext | undefined,
	params: WorkstationEgressEventParams,
): void {
	logDecision(decision, params.loggingMode);
	trackAuditWrite(recordEgressDecisionFailSoft(decision, env, ctx, params));
}

/** Await all in-flight egress audit writes (tests; graceful drain points). */
/** @internal */
export async function flushEgressAuditWrites(): Promise<void> {
	await Promise.all(pendingAuditWrites);
}
