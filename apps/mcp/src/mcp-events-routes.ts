import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { MACHINE_COMMAND_ENDED_EVENT } from "@tedix/api-contract/schemas/mcp-events";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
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
import { getAllowedMcpOrigins, normalizeOrigin } from "./mcp-origin";
import { contentFreeMcpException, createMcpLogger } from "./log";

const log = createMcpLogger("mcp.events");
/**
 * MCP event surfaces the Worker answers before building a server: the
 * interaction-event extension, `subscriptions/listen`, and the internal
 * subscription publish route that forwards events to the subscription Durable
 * Object.
 */

const SUBSCRIPTIONS_LISTEN_METHOD = "subscriptions/listen";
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
			const allowedOrigins = getAllowedMcpOrigins(request, env, resolvedApp);
			const corsOrigin =
				normalizeOrigin(
					request.headers.get("Origin") ?? request.headers.get("origin") ?? "",
				) ??
				allowedOrigins[0] ??
				new URL(request.url).origin;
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

const SUBSCRIPTION_FORWARD_HEADER_ALLOWLIST = new Set([
	"authorization",
	"x-api-key",
	"x-service-binding",
	"x-tedix-acting-user",
	"x-tedix-kernel",
	"x-tedix-org-id",
	"x-tedix-tedi-id",
	"x-tedix-skill-id",
	"x-tedix-skill-run-id",
]);

export type McpSubscriptionBindingEnv = CloudflareEnv & {
	MCP_SUBSCRIPTIONS?: DurableObjectNamespace;
};

type McpSubscriptionPublishBody = {
	kind?: "interaction_response";
	requestId?: string;
	responseId?: string;
	respondedAt?: string;
	appId?: string;
	appIds?: string[];
	organizationId?: string | null;
	method?: string;
	taskId?: string;
	state?: Record<string, unknown>;
	uri?: string;
	params?: Record<string, unknown>;
};

function collectSubscriptionForwardHeaders(
	headers: Headers,
): Record<string, string> {
	const forwarded: Record<string, string> = {};
	for (const [name, value] of headers) {
		const lower = name.toLowerCase();
		if (
			SUBSCRIPTION_FORWARD_HEADER_ALLOWLIST.has(lower) ||
			lower.startsWith("x-tedix-auth-")
		) {
			forwarded[name] = value;
		}
	}
	return forwarded;
}

async function publishSubscriptionEventToApp(
	env: CloudflareEnv,
	appId: string,
	event: Record<string, unknown>,
): Promise<number> {
	const binding = (env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS;
	if (!binding) return 0;
	const response = await durableObjectStubByName(binding, env, appId).fetch(
		"https://mcp-subscriptions.internal/publish",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(event),
		},
	);
	if (!response.ok) return 0;
	const payload = (await response.json().catch(() => ({}))) as {
		delivered?: unknown;
	};
	return typeof payload.delivered === "number" ? payload.delivered : 0;
}

export async function handleInternalSubscriptionPublish(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers)) {
		return new Response(
			JSON.stringify({
				error: "forbidden",
				message: "This internal route accepts only Tedix service calls.",
			}),
			{
				status: 403,
				headers: { "Content-Type": "application/json" },
			},
		);
	}
	let body: McpSubscriptionPublishBody;
	try {
		body = (await request.json()) as McpSubscriptionPublishBody;
	} catch {
		return new Response(JSON.stringify({ error: "Bad Request" }), {
			status: 400,
			headers: { "Content-Type": "application/json" },
		});
	}
	if (isRecord(body) && body.kind === "interaction_response") {
		try {
			const target = interactionEventTarget({
				organization_id: body.organizationId,
				request_id: body.requestId,
			});
			const binding = (env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS;
			if (!binding)
				return Response.json(
					{ ok: false, error: "Event delivery unavailable" },
					{ status: 503 },
				);
			const response = await durableObjectStubByName(
				binding,
				env,
				interactionEventShard(target.organizationId, target.requestId),
			).fetch("https://mcp-subscriptions.internal/events/publish", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...target,
					responseId: body.responseId,
					respondedAt: body.respondedAt,
				}),
			});
			const result = (await response.json()) as {
				accepted?: number;
				error?: unknown;
			};
			return Response.json(
				{ ok: response.ok && !result.error, accepted: result.accepted ?? 0 },
				{ status: response.ok && !result.error ? 200 : 503 },
			);
		} catch (error) {
			if (error instanceof InteractionEventError)
				return Response.json(
					{ ok: false, error: "Invalid reply event" },
					{ status: 400 },
				);
			log.warn("MCP interaction reply publish failed", {
				event: "mcp.interaction_reply.publish_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
			return Response.json(
				{ ok: false, error: "Event delivery unavailable" },
				{ status: 503 },
			);
		}
	}
	const appIds = [
		...(typeof body.appId === "string" ? [body.appId] : []),
		...(Array.isArray(body.appIds)
			? body.appIds.filter((id): id is string => typeof id === "string")
			: []),
	].filter((id, index, all) => id && all.indexOf(id) === index);
	if (appIds.length === 0 || typeof body.method !== "string") {
		return new Response(
			JSON.stringify({ error: "appId/appIds and method are required" }),
			{ status: 400, headers: { "Content-Type": "application/json" } },
		);
	}

	let delivered = 0;
	for (const appId of appIds) {
		delivered += await publishSubscriptionEventToApp(env, appId, {
			organizationId: body.organizationId ?? null,
			method: body.method,
			...(body.taskId ? { taskId: body.taskId } : {}),
			...(body.state ? { state: body.state } : {}),
			...(body.uri ? { uri: body.uri } : {}),
			...(body.params ? { params: body.params } : {}),
		});
	}
	return new Response(JSON.stringify({ ok: true, appIds, delivered }), {
		headers: { "Content-Type": "application/json" },
	});
}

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

	const allowedOrigins = getAllowedMcpOrigins(request, env, resolvedApp);
	const corsOrigin =
		normalizeOrigin(
			request.headers.get("Origin") ?? request.headers.get("origin") ?? "",
		) ??
		allowedOrigins[0] ??
		new URL(request.url).origin;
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
