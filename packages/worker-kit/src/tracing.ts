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

type Callback = (...args: unknown[]) => unknown;

const noopTracing = {
	enterSpan: (_name: string, callback: Callback, ...args: unknown[]) =>
		callback(noopSpan, ...args),
	startActiveSpan: (_name: string, callback: Callback, ...args: unknown[]) =>
		callback(noopSpan, ...args),
	startSpan: () => noopSpan,
	getActiveSpan: () => undefined,
	withActiveSpan: (_span: SpanApi, callback: Callback, ...args: unknown[]) =>
		callback(...args),
};

/**
 * Workers tracing from `cloudflare:workers`, or a no-op when the runtime does
 * not provide it. Cloudflare always provides it, so behavior there is
 * unchanged.
 */
export const tracing: TracingApi =
	(workers as { tracing?: TracingApi }).tracing ??
	(noopTracing as unknown as TracingApi);
