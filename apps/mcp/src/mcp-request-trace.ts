import {
	extractMcpTraceMeta,
	resolveInboundTraceId,
	resolveInboundTracestate,
} from "@tedix/mcp-shared/trace-context";
import { readJsonRpcEnvelope } from "./json-rpc-envelope";

export function createMcpRequestEnvelope(request: Request) {
	// One bounded read of this request's JSON-RPC envelope serves trace metadata
	// and every routing decision below.
	let envelopeRead: ReturnType<typeof readJsonRpcEnvelope> | undefined;
	const readEnvelope = () => (envelopeRead ??= readJsonRpcEnvelope(request));
	const readBody = async () => {
		const envelope = await readEnvelope();
		return envelope && "body" in envelope ? envelope.body : null;
	};
	return { readEnvelope, readBody };
}

export type McpRequestEnvelope = ReturnType<typeof createMcpRequestEnvelope>;

export async function resolveMcpRequestTrace(
	request: Request,
	readEnvelope: McpRequestEnvelope["readEnvelope"],
) {
	// Prefer inbound W3C trace context (HTTP header first, then SEP-414
	// `params._meta.traceparent`) so a caller's distributed trace continues through
	// Tedix; fall back to legacy `X-Trace-Id`, then a fresh UUID.
	const inboundEnvelope =
		request.method === "POST" &&
		(request.headers.get("Content-Type") ?? "").includes("application/json")
			? await readEnvelope()
			: null;
	const inboundTraceMeta =
		inboundEnvelope && "body" in inboundEnvelope
			? extractMcpTraceMeta(inboundEnvelope.body)
			: undefined;
	const traceId = resolveInboundTraceId(request.headers, inboundTraceMeta);
	const tracestate = resolveInboundTracestate(
		request.headers,
		inboundTraceMeta,
	);
	return { traceId, tracestate, inboundTraceMeta };
}

export type McpRequestTrace = Awaited<
	ReturnType<typeof resolveMcpRequestTrace>
>;

export function resolveWorkflowTaskTraceId(
	request: Request,
	body: NonNullable<Awaited<ReturnType<McpRequestEnvelope["readBody"]>>>,
): string {
	return resolveInboundTraceId(request.headers, extractMcpTraceMeta(body));
}
