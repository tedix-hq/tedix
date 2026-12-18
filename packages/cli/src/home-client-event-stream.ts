import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_CLIENT_INFO_META_KEY,
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_PROTOCOL_VERSION_META_KEY,
} from "@tedix/mcp-shared/protocol";
import {
	eventStreamFrame,
	type ChannelSubscription,
	type EventStreamFrame,
} from "./event-poll-client";
import type { FetchLike, TedixHomeClientOptions } from "./home-client-options";
import {
	CLI_CLIENT_CAPABILITIES,
	CLI_CLIENT_INFO,
	createCliRequestTrace,
} from "./home-client-request";

export async function openMcpEventStream(
	connection: Pick<TedixHomeClientOptions, "headers" | "url"> & {
		fetch: FetchLike;
		requestAccessToken: () => Promise<string | undefined>;
	},
	subscriptions: ChannelSubscription[],
	signal?: AbortSignal,
): Promise<AsyncIterable<EventStreamFrame> | null> {
	const trace = createCliRequestTrace(connection.headers);
	const headers = new Headers({
		...trace.headers,
		[MCP_METHOD_HEADER]: "events/stream",
		[MCP_PROTOCOL_VERSION_HEADER]: MCP_MODERN_PROTOCOL_VERSION,
		"Accept-Encoding": "identity",
		"Content-Type": "application/json",
		Accept: "text/event-stream",
	});
	signal?.throwIfAborted();
	const token = await connection.requestAccessToken();
	signal?.throwIfAborted();
	if (token) headers.set("Authorization", `Bearer ${token}`);
	const response = await connection.fetch(connection.url, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: crypto.randomUUID(),
			method: "events/stream",
			params: {
				subscriptions,
				_meta: {
					...trace.meta,
					[MCP_PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
					[MCP_CLIENT_INFO_META_KEY]: CLI_CLIENT_INFO,
					[MCP_CLIENT_CAPABILITIES_META_KEY]: CLI_CLIENT_CAPABILITIES,
				},
			},
		}),
		signal,
	});
	if (
		(response.headers.get("Content-Type") ?? "").includes(
			"text/event-stream",
		) &&
		response.body
	)
		return readEventStreamFrames(response.body);
	const text = await response.text().catch(() => "");
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		payload = undefined;
	}
	const rpcError =
		isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
	if (response.status === 404 || rpcError?.code === -32601) return null;
	if (rpcError) {
		throw new Error(`MCP events/stream error: ${JSON.stringify(rpcError)}`);
	}
	if (!response.ok)
		throw new Error(
			`MCP events/stream failed (${response.status}): ${text.slice(0, 500)}`,
		);
	return null;
}

/**
 * Read `notifications/events` frames off an open `events/stream` SSE body.
 * Keepalive comments, the subscription acknowledgement and the closing result
 * frame are not events and are skipped.
 */
async function* readEventStreamFrames(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<EventStreamFrame> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let end = buffer.indexOf("\n\n");
			while (end >= 0) {
				const chunk = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const data = chunk
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (data) {
					try {
						const message = JSON.parse(data) as unknown;
						if (
							isRecord(message) &&
							message.method === "notifications/events" &&
							isRecord(message.params)
						) {
							const frame = eventStreamFrame(message.params);
							if (frame) yield frame;
						}
					} catch {
						// A malformed frame is skipped; the stream position is unaffected.
					}
				}
				end = buffer.indexOf("\n\n");
			}
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
