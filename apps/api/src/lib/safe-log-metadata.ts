/**
 * Metadata-only production logging helpers.
 *
 * Provider and validation errors can retain request bodies, prompts, tokens,
 * SQL parameters, or response payloads. Never pass those objects directly to
 * console methods. These helpers retain correlation and allowlisted diagnostics
 * without retaining the underlying text.
 */

import {
	serializeException,
	type SerializedException,
} from "@tedix/worker-kit/logger";

type ExceptionTopology = {
	type: string;
	sqlState?: string;
	cause?: ExceptionTopology;
	errors?: ExceptionTopology[];
	truncated?: true;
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
	"DrizzleQueryError",
	"PostgresError",
	"CommitmentWakeTimeoutError",
	"D1ReadTimeoutError",
	"NullThrown",
	"FunctionThrown",
	"ObjectThrown",
	"CircularCause",
	"TruncatedCause",
	"UninspectableThrown",
]);

/** Bounded cause structure for logs that must exclude all thrown text. */
export function safeExceptionTopology(error: unknown): ExceptionTopology {
	const project = (exception: SerializedException): ExceptionTopology => ({
		type: SAFE_EXCEPTION_TYPES.has(exception.type)
			? exception.type
			: "UnknownThrown",
		...(exception.code && { sqlState: exception.code }),
		...(exception.cause && { cause: project(exception.cause) }),
		...(exception.errors && { errors: exception.errors.map(project) }),
		...(exception.truncated && { truncated: true }),
	});
	return project(
		serializeException(error, (value, type) => {
			// node-postgres uses the wire message name "error" for DatabaseError.
			if (
				type === "PostgresError" ||
				(type === "error" &&
					typeof Object.getOwnPropertyDescriptor(value, "severity")?.value ===
						"string")
			) {
				const code = Object.getOwnPropertyDescriptor(value, "code")?.value;
				return { type: "PostgresError", code: sqlState(code) };
			}
		}),
	);
}

const SAFE_ISSUE_SEGMENT = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export function safeIssuePaths(
	issues: readonly { path: readonly PropertyKey[] }[],
): string[] {
	return issues.slice(0, 5).map((issue) => {
		if (issue.path.length === 0) return "(root)";
		return issue.path
			.map((segment) => {
				if (typeof segment === "number") return "[]";
				const text = String(segment);
				return SAFE_ISSUE_SEGMENT.test(text) ? text : "*";
			})
			.join(".")
			.replaceAll(".[]", "[]");
	});
}

/**
 * Counts only, never keys or values. Nodes, keys and depth are counted the
 * way BoundedJsonObjectSchema counts them, so logged maxima size its limits.
 */
export function jsonShapeMetrics(value: Record<string, unknown>) {
	let keys = 0,
		nodes = 0,
		maxDepth = 0;
	const depths = new WeakMap<object, number>([[value, 0]]);
	const json = JSON.stringify(value, function (key, child) {
		const depth = (depths.get(this) ?? 0) + 1;
		nodes++;
		if (depth > maxDepth) maxDepth = depth;
		if (key && !Array.isArray(this)) keys++;
		if (child && typeof child === "object") depths.set(child, depth);
		return child;
	});
	return {
		topLevelKeys: Object.keys(value).length,
		keys,
		nodes,
		maxDepth,
		bytes: new TextEncoder().encode(json).byteLength,
	};
}

/** Logs the shape of runner Attempt metadata to size its input budget. */
export function logAttemptMetadataShape(
	procedure: "startAttempt" | "settleAttempt" | "submitEvidence",
	metadata: Record<string, unknown> | undefined,
) {
	if (!metadata) return;
	try {
		console.info({
			event: "work_attempt_metadata_shape",
			procedure,
			...jsonShapeMetrics(metadata),
		});
	} catch {
		// Measurement must never fail the request.
	}
}

const SAFE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export async function safeTextMetadata(value: string) {
	const encoded = new TextEncoder().encode(value);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));

	return {
		chars: value.length,
		bytes: encoded.byteLength,
		sha256: [...digest.subarray(0, 8)]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join(""),
	};
}

function safeIdentifier(value: unknown): string | undefined {
	return typeof value === "string" && SAFE_IDENTIFIER.test(value)
		? value
		: undefined;
}

/**
 * Fixed infrastructure-failure phrases. Only a phrase from this list is ever
 * logged, so classification cannot leak dynamic content (SQL, params,
 * payloads). Grown as new failure classes appear; production 5xx metadata is
 * otherwise fully hashed and undiagnosable (e.g. a DrizzleQueryError whose D1
 * cause is invisible).
 */
const INFRA_ERROR_PHRASES = [
	"D1_ERROR",
	"D1_EXEC_ERROR",
	"D1_TYPE_ERROR",
	"D1_COLUMN_NOTFOUND",
	"Network connection lost",
	"storage caused object to be reset",
	"reset because its code was updated",
	"hung and would never generate a response",
	"The organization log store is unreachable",
	"The organization log store is not live",
	"Organization log store scope does not match this object",
	"exceeded timeout",
	"timed out",
	"Too many API requests",
	"overloaded",
	"SQLITE_BUSY",
	"SQLITE_CONSTRAINT",
	"SQLITE_FULL",
	"internal error",
	"server error",
	"database is locked",
	"no such table",
	"no such column",
	"constraint failed",
	"malformed JSON",
	"too many SQL variables",
	"CHECK constraint failed",
	"FOREIGN KEY constraint failed",
	"UNIQUE constraint failed",
	"NOT NULL constraint failed",
	"could not determine data type of parameter",
	"too many requests",
	"rate limit",
	"unable to parse",
	"unknown identifier",
	"memory limit",
	"query is too large",
] as const;

function safeErrorClass(message: unknown): string[] | undefined {
	if (typeof message !== "string") return undefined;
	const haystack = message.toLowerCase();
	const matched = INFRA_ERROR_PHRASES.filter((phrase) =>
		haystack.includes(phrase.toLowerCase()),
	);
	return matched.length > 0 ? matched : undefined;
}

const sqlState = (code: unknown) =>
	typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;

const SCHEMA_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$.]{0,127}$/;

/**
 * Name the schema object a Postgres "does not exist" error points at. Table,
 * column and function names are schema identifiers, not data; the thrown text
 * around them (SQL, bound values) is never returned.
 */
function missingSchemaObject(
	message: string,
): { kind: string; name: string } | undefined {
	const match =
		/^(?:(column|relation|function|table|type|schema) "([^"\s]{1,128})"(?: of relation "[^"\s]{1,128}")?|(column) ([^\s]{1,128})) does not exist$/i.exec(
			message,
		);
	if (!match) return undefined;
	const kind = (match[1] ?? match[3])!;
	const name = (match[2] ?? match[4])!;
	if (!SCHEMA_IDENTIFIER.test(name)) return undefined;
	return { kind: kind.toLowerCase(), name };
}

type CauseDiagnostic = {
	name: string;
	messageClass?: string[];
	httpStatus?: string;
	numericCode?: string;
	sqlState?: string;
	missingObject?: ReturnType<typeof missingSchemaObject>;
	pgTable?: string;
	pgColumn?: string;
	pgConstraint?: string;
	pgRoutine?: string;
	valueRedacted: true;
};

// D1/Drizzle can wrap the transport failure more than once. Keep diagnostics
// bounded and allowlisted at every level; never emit SQL or bound parameters.
function safeCauseChain(error: Error): CauseDiagnostic[] | undefined {
	const chain: CauseDiagnostic[] = [];
	const seen = new Set<Error>([error]);
	let cause: unknown = error.cause;
	while (cause instanceof Error && !seen.has(cause) && chain.length < 4) {
		seen.add(cause);
		const numericCode = /\[code:\s*(\d{1,8})\]/i.exec(cause.message)?.[1];
		chain.push({
			name: safeIdentifier(cause.name) ?? "Error",
			messageClass: safeErrorClass(cause.message),
			httpStatus: /\bHTTP ([1-5]\d{2})\b/.exec(cause.message)?.[1],
			numericCode,
			// Postgres SQLSTATE: a fixed five-character class code, no thrown text.
			sqlState: sqlState((cause as { code?: unknown }).code),
			missingObject: missingSchemaObject(cause.message),
			// Postgres error fields that name schema objects, never values.
			pgTable: safeIdentifier((cause as { table?: unknown }).table),
			pgColumn: safeIdentifier((cause as { column?: unknown }).column),
			pgConstraint: safeIdentifier(
				(cause as { constraint?: unknown }).constraint,
			),
			pgRoutine: safeIdentifier((cause as { routine?: unknown }).routine),
			valueRedacted: true,
		});
		cause = cause.cause;
	}
	return chain.length ? chain : undefined;
}

/** Fixed failure categories only; no thrown text, query hashes, or dynamic identifiers. */
export function safeErrorClassification(error: unknown) {
	if (!(error instanceof Error)) return {};
	return {
		messageClass: safeErrorClass(error.message),
		httpStatus: /\bHTTP ([1-5]\d{2})\b/.exec(error.message)?.[1],
		causeChain: safeCauseChain(error)?.map(
			({ messageClass, numericCode, httpStatus, sqlState }) => ({
				messageClass,
				numericCode,
				httpStatus,
				sqlState,
			}),
		),
	};
}

/** Compact Worker revision identifier from deploy env bindings. */
export function resolveWorkerRevision(env: unknown): string {
	if (!env || typeof env !== "object") return "unknown";
	const release = env as {
		CF_VERSION_METADATA?: { id?: unknown };
		GIT_SHA?: unknown;
	};
	const versionId =
		typeof release.CF_VERSION_METADATA?.id === "string"
			? release.CF_VERSION_METADATA.id.trim()
			: "";
	const rawSha =
		typeof release.GIT_SHA === "string" ? release.GIT_SHA.trim() : "";
	const gitSha =
		rawSha && !/^(unknown|configured-via-private-overlay)$/.test(rawSha)
			? rawSha
			: "";
	if (gitSha && versionId) return `${gitSha}@${versionId}`;
	return gitSha || versionId || "unknown";
}

export async function safeErrorMetadata(
	error: unknown,
): Promise<Record<string, unknown>> {
	if (!(error instanceof Error)) {
		return {
			name: "NonError",
			errorMessage: "Non-Error value thrown",
			kind: typeof error,
			thrownValueRedacted: true,
		};
	}

	const detailed = error as Error & {
		cause?: unknown;
		code?: unknown;
		data?: unknown;
	};
	const cause = detailed.cause;
	const source = [detailed, detailed.data, cause].find(
		(value) => value && typeof value === "object" && "issues" in value,
	) as { issues?: unknown } | undefined;
	const fieldPaths = Array.isArray(source?.issues)
		? source.issues.slice(0, 20).flatMap((issue) => {
				const path = (issue as { path?: unknown })?.path;
				if (!Array.isArray(path)) return [];
				return [
					path
						.map((part) =>
							typeof part === "number" ? "[]" : (safeIdentifier(part) ?? "*"),
						)
						.join(".")
						.replaceAll(".[]", "[]"),
				];
			})
		: [];

	const messageClass = safeErrorClass(error.message);
	const causeChain = safeCauseChain(error);
	const state = sqlState(detailed.code);
	const missingObject =
		(state ? missingSchemaObject(error.message) : undefined) ??
		causeChain?.find((entry) => entry.sqlState && entry.missingObject)
			?.missingObject;
	const messagePhrases =
		messageClass ??
		causeChain?.find((entry) => entry.messageClass)?.messageClass;

	return {
		name: safeIdentifier(error.name) ?? "Error",
		errorMessage: missingObject
			? `${missingObject.kind} "${missingObject.name}" does not exist`
			: (messagePhrases?.join("; ") ?? "Error message redacted"),
		causeChain,
		code: safeIdentifier(detailed.code),
		sqlState: state,
		message: await safeTextMetadata(error.message),
		messageClass,
		fieldPaths: fieldPaths.length > 0 ? fieldPaths : undefined,
		cause:
			cause instanceof Error
				? {
						name: safeIdentifier(cause.name) ?? "Error",
						code: safeIdentifier((cause as { code?: unknown }).code),
						messageClass: safeErrorClass(cause.message),
						valueRedacted: true,
					}
				: cause === undefined
					? undefined
					: { kind: typeof cause, valueRedacted: true },
	};
}
