/**
 * The MCP Worker's log field vocabulary.
 *
 * Typed rather than `Record<string, unknown>` so `ReservedLogField` makes
 * `token`, `secret`, `prompt`, `headers`, and `body` **unloggable** in a Worker
 * that resolves OAuth tokens, Descope JWTs, and managed MCP credentials. See
 * `packages/worker-kit/README.md`.
 *
 * This is the CONSOLE/Logpush plane. It is not the Analytics Engine plane:
 * business events (tool calls, latency, success rates, audit rows) go through
 * `trackMcpEvent` / `emitMcpAuditEvent` in `src/mcp/utils/analytics.ts`, which
 * is sampled, dashboard-facing, and audit-authoritative. This plane is
 * unsampled diagnostic prose-turned-fields for an engineer chasing one failure.
 *
 * `authType` is imported from the analytics module on purpose: a log line and
 * an analytics row must label the same caller identically.
 */

import {
	createLogger,
	serializeException,
	type SerializedException,
} from "@tedix/worker-kit/logger";
import type { McpEvent } from "./mcp/utils/analytics";

/**
 * Fields an MCP Worker log line may carry, beyond the emitter-owned ones.
 *
 * Keep names stable — each is a column an operator groups by. Prefer adding a
 * name here over interpolating a value into the message string.
 */
export type McpLogFields = {
	/** App UUID, matching `McpEvent.appId`. */
	appId: string;
	/** Human-readable app slug, matching `McpEvent.appSlug`. */
	appSlug: string;
	/** Organization UUID, matching `McpEvent.organizationId`. */
	organizationId: string;
	/** ID of the reviewed provider identity probe receipt. */
	receiptId: string;
	/** Descope user ID (`sub`), matching `McpEvent.userId`. */
	userId: string;
	/** Tedi ID when the caller resolves to an agent identity. */
	tediId: string;
	/** OAuth client ID or CIMD URL. Never a credential — an identifier. */
	clientId: string;
	/** Fixed diagnostic label for the client that sent a rejected token. */
	client: string;
	/** CLI release or source build version, when supplied in its expected format. */
	cliVersion: string;
	/** How the caller authenticated. Same closed union as the analytics plane. */
	authType: NonNullable<McpEvent["authType"]>;
	/** Descope MCP server (inbound app) identifier. */
	mcpServerId: string;
	/** Host only. A URL path can encode tenant identifiers, so it is not logged. */
	serverHost: string;
	/** Bounded request route label from `mcpRouteLabel`, never the raw path. */
	route: string;
	/** Inbound HTTP method and response status of an edge request line. */
	method: string;
	httpStatus: number;
	/** JSON-RPC method of a rejected MCP call, and the grant check's reason. */
	mcpMethod: string;
	grantReason: string;
	grantPath: string;
	/** Hostname of a CIMD client-metadata document being resolved. */
	cimdHost: string;
	/** Tool or prompt identifier. */
	toolName: string;
	/** HTTP status of an outbound or inbound response. */
	status: number;
	/** Response `Content-Type`, for diagnosing a non-JSON upstream. */
	contentType: string;
	/** Constructor name of a caught error, without its message or stack. */
	errorClass: string;
	/** Fixed phrase a failure message matched (`mcpFailureClass`), never the message. */
	messageClass: string;
	/** Innermost stack frames of an unhandled error as `function@file:line:col` (`mcpThrowSite`). */
	throwSite: string[];
	/** Wall-clock duration of the operation. */
	durationMs: number;
	/** Configured deadline for the operation, to tell a deadline hit from an early drop. */
	timeoutMs: number;
	/** Internal API endpoint a tool is configured to call. */
	endpoint: string;
	/** Time for the R2 epoch lookup to return metadata or report a miss. */
	r2HeadersMs: number;
	/** OAuth scopes required by the operation. Scope names, never a token. */
	requiredScopes: string[];
	/** Value-free browser credential diagnostics; never log the JWT itself. */
	platformAdmin: boolean;
	scopeCount: number;
	hasClientId: boolean;
	hasAuthorizedParty: boolean;
	isTedi: boolean;
	/** Per-request correlation ID shared with the analytics and audit planes. */
	traceId: string;
	/** MCP Task identifier and the execution it routes to; never task input. */
	taskId: string;
	executionId: string;
	/** Stable storage and payment identifiers; never token or signed proof bytes. */
	connectionId: string;
	paymentRequirementId: string;
	paymentReceiptId: string;
	paymentEventId: string;
	/** Budget diagnosis uses an internal step name and bounded technical key. */
	step: string;
	budgetMs: number;
	resourceKey: string;
	/** A slow tools/call: its phase and named-step milliseconds, and the longest step. */
	phaseMs: Record<string, number | null>;
	apiPhaseMs: Record<string, number>;
	stepMs: Record<string, number>;
	slowestStep: string;
	/** The longest phase of a slow tools/call (`handler`, `identity`, ...). */
	slowestPhase: string;
	/** Milliseconds from request start to named gateway points. */
	markMs: Record<string, number>;
	/** The pre-tool deadline a refused tools/call waited for. */
	deadlineMs: number;
	/** Milliseconds from request start until the tool callback began. */
	beforeToolMs: number;
	/** Duration of `slowestStep`. */
	slowestStepMs: number;
	/** Flat request-start-to-mark milliseconds of a refused tools/call (`markAtAuthGrantMs`). */
	[mark: `markAt${string}Ms`]: number;
	/** Which part of a budgeted step ran out: `lane_wait`, `read`, `r2_head`. */
	phase: string;
	/** Time other code held the isolate before a read, or delayed its timer. */
	blockedMs: number;
	lateMs: number;
	/** A slow background write: when it is reported and how long it queued. */
	thresholdMs: number;
	/** Age of a cached copy that was served. */
	ageMs: number;
	queuedMs: number;
	/** Serialized cache payload size, without the payload itself. */
	appCount: number;
	payloadBytes: number;
	/** Number of tedis scanned during a primary tedi roster lookup. */
	tediCount: number;
	/** Counts from a cache purge. */
	r2Deleted: number;
	localEntries: number;
	/**
	 * How the operation ended. A closed union so a dashboard can group on it
	 * without a free-text taxonomy drifting per call site.
	 */
	outcome:
		| "ok"
		| "denied"
		| "blocked"
		| "conflict"
		| "misconfigured"
		| "unavailable"
		| "timeout"
		| "invalid";
	/** Consecutive failed attempts or deliveries, and the attempt number. */
	attempt: number;
	consecutiveFailures: number;
	/** Credential mode that resolved a tedi; a label, never a credential. */
	credentialMode: string;
	/** Stable upstream or API error code, without its message. */
	errorCode: string;
	/** Event feed name of a webhook subscription. */
	eventName: string;
	/** Why an operation was denied or blocked. Short, stable, non-interpolated. */
	reason: string;
	/** First failing JSON pointer and keyword of an output schema check; never the value. */
	schemaPath: string;
	schemaKeyword: string;
	/** Top-level result field names a stored upstream schema does not declare. */
	droppedFields: string[];
};

/**
 * Creates a module-scoped logger restricted to the MCP Worker's vocabulary.
 *
 * `component` is a stable dot-separated identity (`mcp.auth.cimd`), fixed at
 * module scope — never interpolated per request.
 */
export function createMcpLogger(component: string) {
	return createLogger<McpLogFields>({ component });
}

/**
 * A request path can encode tenant or resource identifiers, so logs carry one
 * of a few fixed labels instead of it.
 */
export function mcpRouteLabel(
	pathname: string,
): "/mcp" | "/.well-known/*" | "other" {
	if (pathname === "/mcp" || pathname.startsWith("/mcp/")) return "/mcp";
	if (pathname.startsWith("/.well-known/")) return "/.well-known/*";
	return "other";
}

/**
 * Tool and task errors may echo arguments or results in their message/stack.
 * Keep the bounded exception type/cause topology while omitting those values.
 */
type ContentFreeException = {
	name: string;
	message: string;
	cause?: ContentFreeException;
	errors?: ContentFreeException[];
};

const SAFE_EXCEPTION_TYPES = new Set([
	"Error",
	"AggregateError",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"EvalError",
	"DOMException",
	"NullThrown",
	"FunctionThrown",
	"ObjectThrown",
	"CircularCause",
	"TruncatedCause",
	"UninspectableThrown",
]);

export function contentFreeMcpException(error: unknown): ContentFreeException {
	const redact = (exception: SerializedException): ContentFreeException => ({
		name: SAFE_EXCEPTION_TYPES.has(exception.type)
			? exception.type
			: "UnknownThrown",
		message: "Content omitted",
		...(exception.cause && { cause: redact(exception.cause) }),
		...(exception.errors && {
			errors: exception.errors.map(redact),
		}),
	});
	return redact(serializeException(error));
}

/**
 * Fixed phrases a handler failure is grouped by. Only the matched phrase is
 * logged, never the message that contained it.
 */
const MCP_FAILURE_PHRASES = [
	"Unknown namespace",
	"not exposed in the current gateway catalog",
	"Catalog operation unavailable",
	"Hook source unavailable",
	"Discovery schema loader is unavailable",
	"unknown keys",
	"timed out",
	"exceeded timeout",
	"aborted",
	"Network connection lost",
	"fetch failed",
	"Too many subrequests",
	"exceeded its memory limit",
	"Maximum call stack size exceeded",
	"D1_ERROR",
	"concurrent request rate",
	"internal error",
	"too large",
	"metadata headers exceed",
	"SQLITE_BUSY",
	"no such column",
	"no such table",
	"rate limit",
	"Unexpected token",
	"Cannot read properties of",
	"is not a function",
	// Runtime refusals a plain `Error` carries; on 22 Dec 2026 about 5% of
	// gateway calls failed for four hours as an unclassified `Error`.
	"on behalf of a different request",
	"will never generate a response",
	"Durable Object",
	"overloaded",
	"Subrequest depth",
] as const;

function* mcpErrorMessages(error: unknown, depth = 0): Generator<string> {
	if (depth >= 4 || !(error instanceof Error)) return;
	yield String(error.message);
	yield* mcpErrorMessages(error.cause, depth + 1);
	if (error instanceof AggregateError && Array.isArray(error.errors)) {
		for (const member of error.errors.slice(0, 4)) {
			yield* mcpErrorMessages(member, depth + 1);
		}
	}
}

/** The thrown class and a fixed message class, for grouping failures in logs. */
export function mcpFailureClass(error: unknown): {
	errorClass: string;
	messageClass: string;
} {
	const haystack = [...mcpErrorMessages(error)].join("\n").toLowerCase();
	return {
		errorClass:
			error instanceof Error
				? error.constructor?.name || "Error"
				: error === null
					? "null"
					: typeof error,
		messageClass:
			MCP_FAILURE_PHRASES.find((phrase) =>
				haystack.includes(phrase.toLowerCase()),
			) ?? "unclassified",
	};
}

/** Stack frames kept for an unhandled error: enough to name the failing stage. */
const THROW_SITE_FRAMES = 6;
const THROW_SITE_PART = /^[\w$.<>-]{1,120}$/;

/**
 * Where an unhandled error was thrown, as `function@file:line:col` for its
 * innermost stack frames. Frames name code, never values; the message line is
 * skipped and any frame part outside a code-identifier alphabet is dropped.
 */
export function mcpThrowSite(error: unknown): string[] | undefined {
	let stack: unknown;
	let header = "";
	try {
		if (!(error instanceof Error)) return undefined;
		stack = error.stack;
		header = error.message ? `${error.name}: ${error.message}` : error.name;
	} catch {
		return undefined;
	}
	if (typeof stack !== "string") return undefined;
	// The message may itself contain lines shaped like frames.
	if (!stack.startsWith(header)) return undefined;
	const frames: string[] = [];
	for (const line of stack.slice(header.length).split("\n")) {
		const frame = /^\s*at\s+(?:async\s+)?(?:(\S+)\s+\()?(.*?)\)?\s*$/.exec(
			line,
		);
		if (!frame) continue;
		const name = frame[1] && THROW_SITE_PART.test(frame[1]) ? frame[1] : "?";
		const location = /([^/\\\s()]+):(\d+):(\d+)$/.exec(frame[2] ?? "");
		const file =
			location && THROW_SITE_PART.test(location[1]!)
				? `${location[1]}:${location[2]}:${location[3]}`
				: "?";
		frames.push(`${name}@${file}`);
		if (frames.length >= THROW_SITE_FRAMES) break;
	}
	return frames.length ? frames : undefined;
}

/**
 * The five-digit code Cloudflare R2 appends to its errors, such as `(10058)`.
 * Only the digits are returned, never the message around them.
 */
export function mcpErrorCode(error: unknown): string | undefined {
	for (const message of mcpErrorMessages(error)) {
		const code = /\((\d{5})\)\s*$/.exec(message)?.[1];
		if (code) return code;
	}
	return undefined;
}
