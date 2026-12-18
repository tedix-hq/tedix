/**
 * Organization tool gateway (Work 464d6b8c).
 *
 * An organization inherits the published platform default — its external
 * upstream MCP calls go straight to the configured server — or publishes a
 * versioned `tool-gateway` policy pack pointing calls at its own MCP
 * Streamable HTTP endpoint. When a pack answers, the call is routed to the
 * org's gateway under the org credential the pinned revision names; the
 * gateway owns upstream auth, so the configured tool credential is never
 * fetched or forwarded.
 *
 * Two service-binding reads resolve a call's route:
 * `mcpGovernance/resolveToolGateway` returns the policy (endpoint, auth
 * header, credential reference, revision id — never the secret) and
 * `connections/resolveToolGatewaySecret` releases the decrypted organization
 * secret named by exactly that pinned revision. The credential is read on
 * every call; revocation and rotation take effect at once.
 *
 * A broken override — unparsable policy, a target the shared egress checks
 * refuse, a refused policy read, a missing or refused credential — stops
 * the call (502). A read that throws, times out or answers 5xx stops it as
 * unavailable (503).
 * There is no silent platform fallback.
 */
import { toolGatewayTargetBlockReason } from "@tedix/api-contract/schemas/tool-gateway";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { contentFreeMcpException, createMcpLogger } from "../log";
import { callApiRpc } from "../lib/rpc";
import { credentialDelegationHeaders } from "./credential-identity";
import type { ToolExecutionContext } from "./handler";

const log = createMcpLogger("mcp.tool_gateway");

/** Each control-plane read gets this long before the call stops as unavailable. */
export const TOOL_GATEWAY_READ_TIMEOUT_MS = 5_000;

/** The pinned org gateway a single call routed through. */
export interface ToolGatewayAppliedRoute {
	/** The `policy_packs` revision that answered — the change record pins it. */
	revisionId: string;
	version: number;
	/** The endpoint the call was routed to. Never a credential. */
	endpoint: string;
}

/**
 * Per-call holder handed to the transport and read by the change ledger at
 * append time, so a record names the gateway revision its call pinned.
 */
export interface ToolGatewayRouteState {
	applied?: ToolGatewayAppliedRoute;
}

export interface ResolvedOrgToolGateway {
	endpoint: string;
	authHeader: "authorization" | "api-key";
	revisionId: string;
	version: number;
	/** The decrypted organization secret named by the pinned revision. */
	credential: string;
}

export type ToolGatewayResolution =
	| { kind: "none" }
	| { kind: "ready"; gateway: ResolvedOrgToolGateway }
	/** A published override that cannot be honored — the call stops (502). */
	| { kind: "broken"; revisionId?: string; reason: string }
	/** The control plane could not answer — the call stops (503). */
	| { kind: "unavailable"; reason: string };

function parseGatewayDefinition(
	data: unknown,
): Omit<ResolvedOrgToolGateway, "credential"> | null {
	if (!isRecord(data) || !isRecord(data.gateway)) return null;
	const gateway = data.gateway;
	if (
		typeof gateway.endpoint !== "string" ||
		(gateway.authHeader !== "authorization" &&
			gateway.authHeader !== "api-key") ||
		typeof gateway.revisionId !== "string" ||
		typeof gateway.version !== "number"
	)
		return null;
	return {
		endpoint: gateway.endpoint,
		authHeader: gateway.authHeader,
		revisionId: gateway.revisionId,
		version: gateway.version,
	};
}

/**
 * Resolve the calling organization's tool gateway for one external upstream
 * call. `none` means the organization inherits the platform default and the
 * call keeps its direct transport.
 */
export async function resolveOrgToolGateway(
	ctx: ToolExecutionContext<ToolConfig>,
): Promise<ToolGatewayResolution> {
	const organizationId =
		ctx.app?.organizationId ?? ctx.callerIdentity?.organizationId;
	if (!organizationId) return { kind: "none" };
	const headers = {
		...credentialDelegationHeaders(ctx),
		"X-Tedix-Org-Id": organizationId,
	};

	const policy = await callApiRpc(
		ctx.env,
		"mcpGovernance/resolveToolGateway",
		{ organizationId },
		{ headers, timeoutMs: TOOL_GATEWAY_READ_TIMEOUT_MS },
	).catch((error: unknown) => {
		log.error("Tool gateway policy read threw", {
			event: "tool_gateway.policy_lookup_exception",
			appId: ctx.appId,
			toolName: ctx.toolId,
			organizationId,
			error: contentFreeMcpException(error),
		});
		return { data: null, status: 0 };
	});
	// A thrown or 5xx read is a control-plane outage; a 4xx refusal (unknown
	// or foreign organization) is permanent, so retrying cannot help.
	if (policy.status === 0 || policy.status >= 500) {
		return {
			kind: "unavailable",
			reason: `policy read answered ${policy.status}`,
		};
	}
	if (policy.status < 200 || policy.status >= 300) {
		return {
			kind: "broken",
			reason: `gateway policy refused (${policy.status})`,
		};
	}
	const gateway = parseGatewayDefinition(policy.data);
	if (!gateway) {
		// A published override that does not parse stops the call, never a
		// silent platform fallback.
		if (isRecord(policy.data) && isRecord(policy.data.broken)) {
			const broken = policy.data.broken;
			return {
				kind: "broken",
				...(typeof broken.revisionId === "string"
					? { revisionId: broken.revisionId }
					: {}),
				reason:
					typeof broken.reason === "string"
						? broken.reason
						: "tool gateway policy does not parse",
			};
		}
		return { kind: "none" };
	}

	// Same target checks at each call as at save time: DNS, scheme and host
	// rules are re-evaluated per call, not inherited from publication.
	const blockReason = toolGatewayTargetBlockReason(gateway.endpoint);
	if (blockReason) {
		return {
			kind: "broken",
			revisionId: gateway.revisionId,
			reason: `gateway endpoint refused: ${blockReason}`,
		};
	}

	// Release the pinned revision's credential — re-read there so the
	// reference can never name a secret outside the resolved policy, and so
	// a cross-tenant release is refused by the API.
	const secret = await callApiRpc(
		ctx.env,
		"connections/resolveToolGatewaySecret",
		{ organizationId, revisionId: gateway.revisionId },
		{ headers, timeoutMs: TOOL_GATEWAY_READ_TIMEOUT_MS },
	).catch((error: unknown) => {
		log.error("Tool gateway credential read threw", {
			event: "tool_gateway.credential_lookup_exception",
			appId: ctx.appId,
			toolName: ctx.toolId,
			organizationId,
			error: contentFreeMcpException(error),
		});
		return { data: null, status: 0 };
	});
	const credential =
		isRecord(secret.data) && typeof secret.data.credential === "string"
			? secret.data.credential
			: null;
	// A thrown or 5xx read is a control-plane outage, not a broken override.
	if (secret.status === 0 || secret.status >= 500) {
		return {
			kind: "unavailable",
			reason: `gateway credential read answered ${secret.status}`,
		};
	}
	if (secret.status < 200 || secret.status >= 300 || !credential) {
		return {
			kind: "broken",
			revisionId: gateway.revisionId,
			reason:
				secret.status === 403
					? "gateway credential not authorized for this organization"
					: secret.status >= 300
						? `gateway credential refused (${secret.status})`
						: "gateway credential is missing",
		};
	}
	return { kind: "ready", gateway: { ...gateway, credential } };
}
