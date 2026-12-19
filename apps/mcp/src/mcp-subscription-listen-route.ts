import { isRecord } from "@tedix/api-contract/utils/is-record";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	jsonRpcEnvelopeErrorResponse,
	readJsonRpcEnvelope,
	validateModernFastPathRequest,
} from "./json-rpc-envelope";
import {
	collectSubscriptionForwardHeaders,
	subscriptionCorsOrigin,
	type McpSubscriptionBindingEnv,
} from "./mcp-subscription-forwarding";
import type { ResolvedApp } from "./resolution-types";

const SUBSCRIPTIONS_LISTEN_METHOD = "subscriptions/listen";

export async function maybeHandleSubscriptionsListen(
	request: Request,
	resolvedApp: ResolvedApp,
	env: CloudflareEnv,
): Promise<Response | null> {
	if (request.method !== "POST") return null;
	const envelope = await readJsonRpcEnvelope(request);
	if (envelope && "error" in envelope) return envelope.error;
	if (envelope?.body.method !== SUBSCRIPTIONS_LISTEN_METHOD) return null;

	if (request.headers.get("MCP-Protocol-Version") !== "2026-07-28") {
		return jsonRpcEnvelopeErrorResponse(
			envelope,
			-32022,
			"Unsupported protocol version: subscriptions/listen requires MCP-Protocol-Version 2026-07-28",
		);
	}
	const validationError = validateModernFastPathRequest(request, envelope);
	if (validationError) return validationError;

	const binding = (env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS;
	if (!binding) {
		return jsonRpcEnvelopeErrorResponse(
			envelope,
			-32601,
			"Method not found: subscriptions/listen is not configured for this MCP Worker",
		);
	}

	const corsOrigin = subscriptionCorsOrigin(request, env, resolvedApp);
	const stub = durableObjectStubByName(binding, env, resolvedApp.app.id);
	return stub.fetch("https://mcp-subscriptions.internal/listen", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			requestId: envelope.body.id ?? null,
			params: isRecord(envelope.body.params) ? envelope.body.params : {},
			mcpUrl: request.url,
			authHeaders: collectSubscriptionForwardHeaders(request.headers),
			corsOrigin,
			organizationId:
				request.headers.get("x-tedix-auth-org-id") ??
				resolvedApp.app.organizationId ??
				null,
		}),
	});
}
