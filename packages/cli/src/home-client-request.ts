import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_TASKS_EXTENSION } from "@tedix/mcp-shared/protocol";
import {
	formatTraceparent,
	parseTraceparentTraceId,
	resolveInboundTracestate,
} from "@tedix/mcp-shared/trace-context";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import type { CliTrafficComponent } from "./gateway-traffic";
import { CLI_VERSION } from "./shared";

export const CLI_CLIENT_INFO = { name: "tedix-cli", version: CLI_VERSION };
export const CLI_CLIENT_CAPABILITIES = {
	elicitation: { form: {} },
	extensions: { [MCP_TASKS_EXTENSION]: {} },
};

export function normalizeHomeClientHeaders(
	url: string,
	inputHeaders: Record<string, string>,
	component: CliTrafficComponent,
): Readonly<Record<string, string>> {
	// Snapshot the headers so caller mutation cannot change the gateway binding.
	const headers: Readonly<Record<string, string>> = Object.freeze({
		...inputHeaders,
		"x-tedix-component": component,
		"x-tedix-cli-version": CLI_VERSION,
	});
	try {
		const host = new URL(url).hostname;
		// The local MCP edge resolves the app from the host.
		if (
			(host === "localhost" || host === "127.0.0.1") &&
			!headers["X-Tedix-Host"]
		) {
			return { ...headers, "X-Tedix-Host": "tedix-unified.mcp.tedix.tech" };
		}
	} catch {
		// Let the transport report a malformed URL.
	}
	return headers;
}

/** One request-local receipt shared by HTTP and MCP SEP-414 metadata. */
export function createCliRequestTrace(
	inputHeaders: Record<string, string>,
	inputMeta?: unknown,
): {
	traceId: string;
	headers: Record<string, string>;
	meta: Record<string, unknown>;
} {
	const headers = new Headers(inputHeaders);
	const meta = isRecord(inputMeta) ? inputMeta : {};
	const validParent = (value: unknown): string | undefined => {
		if (typeof value !== "string") return undefined;
		const parent = value.trim().toLowerCase();
		return parseTraceparentTraceId(parent) ? parent : undefined;
	};
	const parent =
		validParent(headers.get("traceparent")) ?? validParent(meta.traceparent);
	const traceId = parseTraceparentTraceId(parent) ?? crypto.randomUUID();
	const traceparent = parent ?? formatTraceparent(traceId)!;
	const tracestate = resolveInboundTracestate(headers, meta);
	headers.set("traceparent", traceparent);
	if (tracestate) headers.set("tracestate", tracestate);
	return {
		traceId,
		headers: Object.fromEntries(headers.entries()),
		meta: { ...meta, traceparent, ...(tracestate ? { tracestate } : {}) },
	};
}

export function traceCliRequestError(
	error: unknown,
	method: string,
	traceId: string,
): Error {
	if (!(error instanceof Error)) {
		return new Error(`MCP ${method} request failed [traceId: ${traceId}]`, {
			cause: error,
		});
	}
	const message = `${error.message} [traceId: ${traceId}]`;
	// Clone rather than mutate shared or immutable provider errors. Preserve
	// their prototype and fields for existing retry, auth and abort classification.
	const receipt =
		error instanceof DOMException
			? new DOMException(message, error.name)
			: new Error(message);
	if (!(error instanceof DOMException))
		Object.setPrototypeOf(receipt, Object.getPrototypeOf(error));
	for (const key of Reflect.ownKeys(error)) {
		if (key === "message" || key === "stack") continue;
		const descriptor = Object.getOwnPropertyDescriptor(error, key);
		if (descriptor) Object.defineProperty(receipt, key, descriptor);
	}
	if (!("cause" in receipt))
		Object.defineProperty(receipt, "cause", { value: error });
	return receipt;
}

function parseMcpJson(
	payload: string,
	method: string,
): { error?: unknown; result?: unknown } {
	try {
		return JSON.parse(payload) as { error?: unknown; result?: unknown };
	} catch {
		throw new Error(
			`MCP ${method} returned invalid JSON: ${payload.slice(0, 120)}`,
		);
	}
}

export function parseMcpResponsePayload(
	text: string,
	method: string,
): { error?: unknown; result?: unknown } {
	const trimmed = text.trim();
	if (!trimmed) throw new Error(`MCP ${method} returned an empty response`);
	if (trimmed.startsWith("{")) {
		return parseMcpJson(trimmed, method);
	}
	for (const event of trimmed.split(/\r?\n\r?\n/).reverse()) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();
		if (data && data !== "[DONE]" && data.startsWith("{")) {
			return parseMcpJson(data, method);
		}
	}
	throw new Error(
		`MCP ${method} returned unsupported response content: ${trimmed.slice(0, 120)}`,
	);
}

/**
 * The API rejects a forwarded access token that has expired
 * (apps/api/src/rpc/orpc.ts). It arrives as an application-level UNAUTHORIZED,
 * so it is matched on the server's own wording rather than a status code.
 */
export function isExpiredSessionError(error: unknown): boolean {
	const message =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "";
	return /Forwarded MCP user token is expired/i.test(message);
}

/** Normalize a completed MCP tool result after task polling and approval input. */
export function unwrapToolResult(
	result: unknown,
	toolName = "tedix-cli.tool",
): unknown {
	return unwrapCallToolResult(result, toolName);
}
