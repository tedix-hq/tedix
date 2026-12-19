import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { MACHINE_COMMAND_ENDED_EVENT } from "@tedix/api-contract/schemas/mcp-events";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import {
	subscribeEventWebhook,
	unsubscribeEventWebhook,
} from "./event-webhooks";
import { interactionReplyEventDefinition } from "./interaction-event-definition";
import { interactionEventShard } from "./interaction-event-shard";
import { interactionEventTarget } from "./interaction-event-target";
import {
	authorizeEventCaller,
	eventAuthorizationError,
	simulateEventAuthorizerTimeout,
} from "./interaction-event-auth";
import {
	listUpstreamEventDefinitions,
	upstreamEventArguments,
} from "./upstream-events";
import {
	assertEventCursor,
	eventArguments,
	eventReadScopes,
} from "./work-event-arguments";
import {
	isPollableEvent,
	type PollableEventName,
	pollableEventDefinitions,
} from "./work-event-definitions";
import { pollEvent } from "./work-events";
import type { EventStreamSubscription } from "./subscription-matching";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ResolvedApp } from "./resolution-types";
import {
	jsonRpcEnvelopeErrorResponse,
	jsonRpcEnvelopeResponse,
	readJsonRpcEnvelope,
	validateModernFastPathRequest,
} from "./json-rpc-envelope";

import {
	eventErrorPayload,
	InteractionEventError,
	webhookEventErrorCode,
} from "./mcp-events-errors";
import {
	collectSubscriptionForwardHeaders,
	subscriptionCorsOrigin,
	type McpSubscriptionBindingEnv,
} from "./mcp-subscription-forwarding";

export const MCP_EVENTS_EXTENSION = "io.modelcontextprotocol/events";

const EVENT_STREAM_MAX_SUBSCRIPTIONS = 20;

/**
 * Validate one `events/stream` subscription list: the same pollable events,
 * argument shapes and opaque cursors `events/poll` accepts.
 */
function eventStreamSubscriptions(value: unknown): Array<
	Omit<EventStreamSubscription, "name" | "arguments"> & {
		name: PollableEventName;
		arguments: Record<string, string> & { organization_id: string };
	}
> {
	if (
		!Array.isArray(value) ||
		value.length === 0 ||
		value.length > EVENT_STREAM_MAX_SUBSCRIPTIONS
	)
		throw InteractionEventError.invalidParams(
			`subscriptions must list 1-${EVENT_STREAM_MAX_SUBSCRIPTIONS} event feeds`,
		);
	return value.map((entry) => {
		if (!isRecord(entry))
			throw InteractionEventError.invalidParams("Invalid subscription");
		const name = entry.name;
		if (!isPollableEvent(name))
			throw InteractionEventError.unknownEvent("Unknown poll event");
		const args = eventArguments(name, entry.arguments);
		const cursor = entry.cursor ?? null;
		if (cursor !== null && typeof cursor !== "string")
			throw InteractionEventError.invalidParams("Invalid cursor");
		if (cursor) assertEventCursor(name, cursor);
		return { name, arguments: args, cursor };
	});
}

/**
 * Upstream event types for events/list, keyed by `params.organization_id`.
 * Without an organization the answer stays Tedix-native only; with one, the
 * caller needs the same human OAuth grant as events/poll.
 */
async function upstreamEventsForList(
	env: CloudflareEnv,
	params: Record<string, unknown>,
	authorization: string | null,
	mcpUrl: string,
) {
	const organizationId = params.organization_id;
	if (organizationId === undefined) return [];
	const { organization_id } = upstreamEventArguments({
		organization_id: organizationId,
	});
	if (!authorization?.startsWith("Bearer "))
		throw InteractionEventError.humanOAuthRequired();
	return listUpstreamEventDefinitions(env, {
		authorization,
		mcpUrl,
		organizationId: organization_id,
	});
}

export async function maybeHandleInteractionEvents(
	request: Request,
	env: CloudflareEnv,
	enabled: boolean,
	webhooksEnabled = false,
	resolvedApp?: ResolvedApp,
): Promise<Response | null> {
	if (request.method !== "POST" || !enabled) return null;
	const envelope = await readJsonRpcEnvelope(request);
	if (envelope && "error" in envelope) return envelope.error;
	if (
		!envelope ||
		![
			"events/list",
			"events/poll",
			"events/stream",
			"events/subscribe",
			"events/unsubscribe",
		].includes(String(envelope.body.method))
	)
		return null;
	const violation = validateModernFastPathRequest(request, envelope);
	if (violation) return violation;
	if (
		request.headers.get("MCP-Protocol-Version") !== MCP_MODERN_PROTOCOL_VERSION
	)
		return jsonRpcEnvelopeErrorResponse(
			envelope,
			-32022,
			"Events require MCP 2026-07-28",
		);
	const params = isRecord(envelope.body.params) ? envelope.body.params : {};
	const authorization = request.headers.get("Authorization");
	const resource = new URL(request.url);
	resource.pathname = "/mcp";
	resource.search = "";
	resource.hash = "";
	const method = envelope.body.method;
	const unsubscribing = method === "events/unsubscribe";
	const webhookMethod = unsubscribing || method === "events/subscribe";
	const simulateTimeout =
		request.headers.get("X-Tedix-Event-Authorizer-Test") === "timeout";
	const errorResponse = (error: unknown, source?: "subscriptionObject") => {
		const { code, message, data } = eventErrorPayload(error, source);
		return jsonRpcEnvelopeErrorResponse(
			envelope,
			webhookMethod ? webhookEventErrorCode(request, code) : code,
			message,
			data,
		);
	};
	try {
		if (method === "events/list") {
			return jsonRpcEnvelopeResponse(envelope, {
				resultType: "complete",
				events: [
					...pollableEventDefinitions.map((event) => {
						const delivery = [
							...event.delivery,
							...(webhooksEnabled &&
							event.name !== interactionReplyEventDefinition.name &&
							event.name !== "lane.requested" &&
							event.name !== MACHINE_COMMAND_ENDED_EVENT &&
							!event.delivery.includes("webhook")
								? ["webhook"]
								: []),
							"stream",
						];
						return { ...event, delivery };
					}),
					...(await upstreamEventsForList(
						env,
						params,
						authorization,
						resource.toString(),
					)),
				],
			});
		}
		if (method === "events/stream") {
			const binding = (env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS;
			if (!binding || !resolvedApp)
				throw new InteractionEventError(
					-32601,
					"Method not found: events/stream is not configured for this MCP Worker",
				);
			if (!authorization?.startsWith("Bearer "))
				throw InteractionEventError.humanOAuthRequired();
			const subscriptions = eventStreamSubscriptions(params.subscriptions);
			// Authorize once per feed up front so a rejected grant answers with a
			// JSON-RPC error instead of a stream that never delivers. The Durable
			// Object revalidates through pollEvent on every tick.
			try {
				for (const subscription of subscriptions) {
					await authorizeEventCaller(
						env,
						{
							authorization,
							mcpUrl: resource.toString(),
							organizationId: subscription.arguments.organization_id,
						},
						eventReadScopes(subscription.name),
					);
				}
				const organizationId = subscriptions[0]?.arguments.organization_id;
				// A mixed-organization stream must remain unaffected.
				if (
					simulateTimeout &&
					organizationId &&
					subscriptions.every(
						(feed) => feed.arguments.organization_id === organizationId,
					)
				)
					simulateEventAuthorizerTimeout(env, organizationId);
			} catch (error) {
				throw eventAuthorizationError(
					error,
					"Current human OAuth access to this organization and event is required",
				);
			}
			const corsOrigin = subscriptionCorsOrigin(request, env, resolvedApp);
			return await durableObjectStubByName(
				binding,
				env,
				resolvedApp.app.id,
			).fetch("https://mcp-subscriptions.internal/events/stream", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					requestId: envelope.body.id ?? null,
					subscriptions,
					mcpUrl: resource.toString(),
					authHeaders: collectSubscriptionForwardHeaders(request.headers),
					corsOrigin,
				}),
			});
		}
		if (method === "events/poll") {
			if (!authorization?.startsWith("Bearer "))
				throw InteractionEventError.humanOAuthRequired();
			return jsonRpcEnvelopeResponse(envelope, {
				resultType: "complete",
				...(await pollEvent(
					env,
					{ authorization, mcpUrl: resource.toString() },
					params,
				)),
			});
		}
		const name = params.name;
		if (typeof name !== "string" || name.trim().length === 0)
			throw InteractionEventError.invalidParams("Event name is required");
		if (!isPollableEvent(name)) throw InteractionEventError.unknownEvent();
		const interaction = name === interactionReplyEventDefinition.name;
		// Ledger subscriptions can still be removed after the app disables delivery.
		if (
			name === "lane.requested" ||
			(!interaction && !webhooksEnabled && !unsubscribing)
		)
			throw InteractionEventError.webhookUnsupported();
		if (!authorization?.startsWith("Bearer "))
			throw InteractionEventError.humanOAuthRequired();
		const caller = { authorization, mcpUrl: resource.toString() };
		if (!interaction)
			return jsonRpcEnvelopeResponse(envelope, {
				resultType: "complete",
				...(unsubscribing
					? await unsubscribeEventWebhook(env, caller, params)
					: await subscribeEventWebhook(env, caller, params)),
			});
		const target = interactionEventTarget(params.arguments);
		const binding = (env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS!;
		const response = await durableObjectStubByName(
			binding,
			env,
			interactionEventShard(target.organizationId, target.requestId),
		).fetch(
			"https://mcp-subscriptions.internal/events/" +
				(unsubscribing ? "unsubscribe" : "subscribe"),
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					credential: { ...caller, ...target },
					params,
					simulateTimeout,
				}),
			},
		);
		if (!response.ok) throw new Error("Subscription object unavailable");
		const result: unknown = await response.json();
		if (!isRecord(result))
			throw new Error("Invalid subscription object response");
		if ("error" in result)
			return errorResponse(result.error, "subscriptionObject");
		return jsonRpcEnvelopeResponse(envelope, {
			resultType: "complete",
			...result,
		});
	} catch (error) {
		return errorResponse(error);
	}
}
