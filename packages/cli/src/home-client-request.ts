import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_TASKS_EXTENSION } from "@tedix/mcp-shared/protocol";
import {
	formatTraceparent,
	parseTraceparentTraceId,
	resolveInboundTracestate,
} from "@tedix/mcp-shared/trace-context";
import { CLI_VERSION } from "./shared";

export const CLI_CLIENT_INFO = { name: "tedix-cli", version: CLI_VERSION };
export const CLI_CLIENT_CAPABILITIES = {
	elicitation: { form: {} },
	extensions: { [MCP_TASKS_EXTENSION]: {} },
};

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
