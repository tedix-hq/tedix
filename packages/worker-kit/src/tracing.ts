import * as workers from "cloudflare:workers";

type TracingApi = typeof workers.tracing;
type SpanApi = ReturnType<TracingApi["startSpan"]>;

/**
 * A span that records nothing. Used only where the runtime has no tracing API,
 * such as a self-hosted installation.
 */
const noopSpan = {
	isTraced: false,
	spanContext: () => ({ traceId: "", spanId: "", traceFlags: 0 }),
	setAttribute: () => noopSpan,
	setAttributes: () => noopSpan,
	recordException: () => {},
	updateName: () => noopSpan,
	setStatus: () => noopSpan,
	end: () => {},
	addLink: () => noopSpan,
	addLinks: () => noopSpan,
} as unknown as SpanApi;

const noopTracing: Omit<TracingApi, "Span"> = {
	enterSpan: (_name, callback, ...args) => callback(noopSpan, ...args),
	startActiveSpan: (_name, callback, ...args) => callback(noopSpan, ...args),
	startSpan: () => noopSpan,
	getActiveSpan: () => undefined,
	withActiveSpan: (_span, callback, ...args) => callback(...args),
};

/**
 * Workers tracing from `cloudflare:workers`, or a no-op when the runtime does
 * not provide it. Cloudflare always provides it, so behavior there is
 * unchanged.
 */
export const tracing: TracingApi =
	(workers as { tracing?: TracingApi }).tracing ?? (noopTracing as TracingApi);
