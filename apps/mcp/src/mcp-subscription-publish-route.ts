import { isRecord } from "@tedix/api-contract/utils/is-record";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { interactionEventShard } from "./interaction-event-shard";
import { interactionEventTarget } from "./interaction-event-target";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { InteractionEventError } from "./mcp-events-errors";
import type { McpSubscriptionBindingEnv } from "./mcp-subscription-forwarding";

const log = createMcpLogger("mcp.events");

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
