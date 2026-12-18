import type {
	JSONRPCMessage,
	JSONRPCRequest,
} from "@modelcontextprotocol/server";
import { ProtocolError } from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { McpCompletionRequest } from "./transport-options";
import { taskError } from "./transport-tasks";
import type { StatelessMcpTransportContext } from "./transport-internal";

const COMPLETION_MAX_VALUES = 100;

/**
 * 2026-07-28 `completion/complete` (autocomplete). Validates the request
 * shape, runs the mounted handler, and caps the result at 100 values per the
 * spec. Without a mounted handler this is method-not-found.
 */
export async function handleCompletionRequest(
	transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
): Promise<JSONRPCMessage> {
	if (!transport.completionHandler) {
		return taskError(
			transport,
			request,
			-32_601,
			`Method not found: ${request.method}`,
		);
	}

	const params = isRecord(request.params) ? request.params : {};
	const ref = isRecord(params.ref) ? params.ref : {};
	const argument = isRecord(params.argument) ? params.argument : {};
	const refType = ref.type;
	if (refType !== "ref/prompt" && refType !== "ref/resource") {
		return taskError(
			transport,
			request,
			-32_602,
			"Invalid params: ref.type must be ref/prompt or ref/resource",
		);
	}
	if (refType === "ref/prompt" && typeof ref.name !== "string") {
		return taskError(
			transport,
			request,
			-32_602,
			"Invalid params: ref.name is required for ref/prompt",
		);
	}
	if (refType === "ref/resource" && typeof ref.uri !== "string") {
		return taskError(
			transport,
			request,
			-32_602,
			"Invalid params: ref.uri is required for ref/resource",
		);
	}
	if (typeof argument.name !== "string" || typeof argument.value !== "string") {
		return taskError(
			transport,
			request,
			-32_602,
			"Invalid params: argument.name and argument.value are required",
		);
	}

	const completionRequest: McpCompletionRequest = {
		ref:
			refType === "ref/prompt"
				? { type: refType, name: ref.name as string }
				: { type: refType, uri: ref.uri as string },
		argument: { name: argument.name, value: argument.value },
		...(isRecord(params.context) && isRecord(params.context.arguments)
			? {
					context: {
						arguments: params.context.arguments as Record<string, string>,
					},
				}
			: {}),
	};

	try {
		const result = await transport.completionHandler(completionRequest);
		const values = (result.values ?? []).slice(0, COMPLETION_MAX_VALUES);
		const completion: Record<string, unknown> = { values };
		if (typeof result.total === "number") completion.total = result.total;
		if (typeof result.hasMore === "boolean")
			completion.hasMore = result.hasMore;
		return {
			jsonrpc: "2.0",
			id: request.id,
			result: { resultType: "complete", completion },
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return taskError(transport, request, -32_603, message);
	}
}

export async function handleDirectoryReadRequest(
	transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
): Promise<JSONRPCMessage> {
	if (!transport.directoryReadHandler) {
		return taskError(
			transport,
			request,
			-32_601,
			`Method not found: ${request.method}`,
		);
	}

	const params = isRecord(request.params) ? request.params : {};
	if (typeof params.uri !== "string" || params.uri.length === 0) {
		return taskError(
			transport,
			request,
			-32_602,
			"Invalid params: uri is required",
		);
	}
	if (params.cursor != null && typeof params.cursor !== "string") {
		return taskError(
			transport,
			request,
			-32_602,
			"Invalid params: cursor must be a string",
		);
	}

	try {
		const result = await transport.directoryReadHandler({
			uri: params.uri,
			...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
		});
		return {
			jsonrpc: "2.0",
			id: request.id,
			result: {
				resultType: "complete",
				resources: Array.isArray(result.resources) ? result.resources : [],
				...(typeof result.nextCursor === "string"
					? { nextCursor: result.nextCursor }
					: {}),
			},
		};
	} catch (error) {
		if (error instanceof ProtocolError) {
			return taskError(
				transport,
				request,
				error.code,
				error.message,
				isRecord(error.data) ? error.data : undefined,
			);
		}
		const message = error instanceof Error ? error.message : String(error);
		return taskError(transport, request, -32_602, message);
	}
}

/**
 * 2026-07-28 `subscriptions/listen` decision (DESCOPED HERE, by design).
 *
 * The spec replaces the legacy HTTP GET SSE channel + `resources/subscribe`
 * with a single long-lived POST request that streams subscription
 * notifications for as long as the connection is held open. That model is
 * fundamentally incompatible with THIS transport: we are STATELESS and
 * per-request (see the file header) — every POST resolves to exactly one JSON
 * response and the Worker has no durable connection, no subscription
 * registry, and nowhere to push server-initiated frames (the SDK `send()`
 * path already drops standalone notifications). The existing GET→405 contract
 * is the matching stance for the same reason.
 *
 * Rather than crash or hang, we return a spec-shaped JSON-RPC error
 * (`-32601` method-not-found) explaining the stateless stance, so a modern
 * client gets a clear, non-fatal signal and falls back to polling
 * (`resources/read`, `tasks/get`).
 *
 * A durable subscription surface already exists and is the established,
 * adopted pattern for this need: `apps/mcp/src/subscriptions.ts`
 * (`McpSubscriptionDurableObject`, mounted as the `MCP_SUBSCRIPTIONS`
 * binding) + `apps/mcp/src/subscription-publisher.ts` (server-side fan-out
 * into that DO). That surface is reached directly by `apps/mcp/src/index.ts`
 * BEFORE it ever calls `mountMcp()` — it is a stateful Worker (Durable
 * Object), deliberately kept off this stateless primitive. Do not bolt a
 * long-lived stream onto `StatelessMcpTransport`; extend the DO surface
 * instead.
 */
export function handleSubscriptionsListen(
	transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
): JSONRPCMessage {
	return taskError(
		transport,
		request,
		-32_601,
		"Method not found: subscriptions/listen is not supported by the Tedix stateless MCP transport (no long-lived connection); poll resources/read or tasks/get instead",
		{ reason: "stateless-transport", transport: "stateless" },
	);
}
