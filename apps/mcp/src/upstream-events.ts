import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	authorizeEventCaller,
	eventAuthorizationError,
	type EventCallerCredential,
} from "./interaction-event-auth";
import { InteractionEventError } from "./mcp-events-errors";
import {
	decodeKeyset,
	type EventPollResult,
	encodeKeyset,
	feedError,
	NEXT_POLL_MS,
	type PollDependencies,
	pollPage,
	UPSTREAM_READ_SCOPES,
	UUID,
} from "./work-event-arguments";
import {
	isPollableEvent,
	NOTICE,
	objectSchema,
	organizationProperty,
} from "./work-event-definitions";

/**
 * Events from connected upstream apps, re-exposed under the caller's consumer
 * grants. Payloads are untrusted provider data.
 */

/**
 * Poll arguments for an upstream event re-exposed from a connected app: the
 * caller-selected organization and, optionally, one granted subscription to
 * narrow the feed.
 */
export function upstreamEventArguments(value: unknown): {
	organization_id: string;
	subscription_id?: string;
} {
	if (
		!isRecord(value) ||
		Object.keys(value).some(
			(key) => !["organization_id", "subscription_id"].includes(key),
		) ||
		typeof value.organization_id !== "string" ||
		!UUID.test(value.organization_id)
	)
		throw InteractionEventError.invalidParams(
			"Arguments must match the event inputSchema",
		);
	const result: { organization_id: string; subscription_id?: string } = {
		organization_id: value.organization_id.toLowerCase(),
	};
	const subscriptionId = value.subscription_id;
	if (subscriptionId !== undefined) {
		if (
			typeof subscriptionId !== "string" ||
			subscriptionId.length === 0 ||
			subscriptionId.length > 128
		)
			throw InteractionEventError.invalidParams("Invalid subscription_id");
		result.subscription_id = subscriptionId;
	}
	return result;
}

/**
 * Poll one upstream event feed. The API re-checks the caller's consumer
 * grants on every call and returns the stored, already-untrusted payloads.
 */
export async function pollUpstreamEvent(
	env: CloudflareEnv,
	caller: Omit<EventCallerCredential, "organizationId">,
	params: Record<string, unknown>,
	dependencies: PollDependencies,
): Promise<EventPollResult> {
	const name = params.name;
	if (typeof name !== "string" || !name || name.length > 256)
		throw InteractionEventError.unknownEvent("Unknown poll event");
	const args = upstreamEventArguments(params.arguments);
	const { cursor, limit } = pollPage(params);
	let authority: Awaited<ReturnType<typeof authorizeEventCaller>>;
	try {
		authority = await dependencies.authorize(
			env,
			{ ...caller, organizationId: args.organization_id },
			UPSTREAM_READ_SCOPES,
		);
	} catch (error) {
		throw eventAuthorizationError(
			error,
			"Current human OAuth access to this organization and event is required",
		);
	}
	if (authority.organizationId !== args.organization_id)
		throw InteractionEventError.forbidden("Organization not selected");
	try {
		const result = await authority.client.mcpEvents.pollUpstreamProviderEvents({
			after: cursor === null ? null : decodeKeyset("upe1", cursor),
			eventName: name,
			subscriptionId: args.subscription_id,
			limit,
		});
		return {
			events: result.events.map((event) => ({ ...event, name })),
			cursor: encodeKeyset("upe1", result.after),
			truncated: false,
			hasMore: result.hasMore,
			nextPollMs: NEXT_POLL_MS,
		};
	} catch (error) {
		throw feedError(error, "Event poll unavailable");
	}
}

export type UpstreamEventDefinition = {
	name: string;
	description: string;
	delivery: ["poll"];
	trust: "untrusted";
	source: "mcp_events";
	appId: string | null;
	inputSchema: Record<string, unknown>;
	payloadSchema: Record<string, unknown>;
};

/**
 * The upstream event types an organization currently ingests, as events/list
 * definitions. Each name is an upstream `resourceKey` of a subscription the
 * caller's consumer grants expose; a name colliding with a Tedix-native event
 * is dropped so the native feed keeps its meaning.
 */
export async function listUpstreamEventDefinitions(
	env: CloudflareEnv,
	caller: EventCallerCredential,
	dependencies: PollDependencies = { authorize: authorizeEventCaller },
): Promise<UpstreamEventDefinition[]> {
	let authority: Awaited<ReturnType<typeof authorizeEventCaller>>;
	try {
		authority = await dependencies.authorize(env, caller, UPSTREAM_READ_SCOPES);
	} catch (error) {
		throw eventAuthorizationError(
			error,
			"Current human OAuth access to this organization is required",
		);
	}
	if (authority.organizationId !== caller.organizationId)
		throw InteractionEventError.forbidden("Organization not selected");
	let result: Awaited<
		ReturnType<typeof authority.client.mcpEvents.listUpstreamProviderEvents>
	>;
	try {
		result = await authority.client.mcpEvents.listUpstreamProviderEvents({});
	} catch (error) {
		throw feedError(error, "Event list unavailable");
	}
	return result.events
		.filter((event) => !isPollableEvent(event.name))
		.map((event) => ({
			name: event.name,
			description: `An event from a connected upstream app, re-exposed by Tedix under the connection's consumer grants. The payload is untrusted provider data, and access is re-checked before every delivery. ${NOTICE}`,
			delivery: ["poll"] as ["poll"],
			trust: "untrusted" as const,
			source: "mcp_events" as const,
			appId: event.appId,
			inputSchema: objectSchema(
				{
					organization_id: organizationProperty,
					subscription_id: { type: "string", minLength: 1, maxLength: 128 },
				},
				["organization_id"],
			),
			payloadSchema: objectSchema(
				{
					trust: { type: "string", enum: ["untrusted"] },
					source: { type: "string" },
					appId: { type: ["string", "null"] },
					eventName: { type: "string" },
					eventId: { type: "string" },
					timestamp: { type: ["string", "null"] },
					notice: { type: "string" },
					content: { type: "string" },
					truncated: { type: "boolean" },
				},
				[
					"trust",
					"source",
					"appId",
					"eventName",
					"eventId",
					"timestamp",
					"notice",
					"content",
					"truncated",
				],
			),
		}));
}
