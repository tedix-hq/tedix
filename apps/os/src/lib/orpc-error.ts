/**
 * oRPC client-error introspection for the Tedix OS surfaces.
 *
 * The OS reads canonical `apps/api` procedures whose authorization planes
 * differ: `workItems.*` is a single-plane `withAuth` exemption, while
 * `organizationPurpose.*` additionally requires `settings:manage`/`apps:read`
 * and `projects.list` requires `tedis:read`/`mcp:memory`. A member who can see
 * the board therefore CAN legitimately be refused the purpose charter or the
 * project list. That is an authorization state, not an outage, and a surface
 * that renders it as "unavailable — Forbidden" teaches the operator to distrust
 * a working system. These helpers let each section tell the two apart.
 */

/** The oRPC error `code` on a thrown client error, when it carries one. */
export function orpcErrorCode(error: unknown): string | null {
	if (typeof error !== "object" || error === null) return null;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : null;
}

/** The machine-readable reason in oRPC error data, when present. */
export function orpcErrorReason(error: unknown): string | null {
	if (typeof error !== "object" || error === null) return null;
	const data = (error as { data?: unknown }).data;
	if (typeof data !== "object" || data === null) return null;
	const reason = (data as { reason?: unknown }).reason;
	return typeof reason === "string" ? reason : null;
}

/**
 * True when the read was REFUSED for this principal rather than failing.
 * `UNAUTHORIZED` (no/expired credential) and `FORBIDDEN` (credential lacks the
 * scope or role) are both "you may not read this", which no retry fixes.
 */
export function isAuthorizationError(error: unknown): boolean {
	const code = orpcErrorCode(error);
	return code === "FORBIDDEN" || code === "UNAUTHORIZED";
}

/** Matches the typed oRPC CONFLICT error (lost revision CAS / taken name). */
export function isConflictError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "CONFLICT"
	);
}

/**
 * True when the server answered that the addressed resource does not exist.
 *
 * This is the ONLY evidence of absence a surface may act on. A slow read, an
 * aborted request, or a transport failure is silence, not a 404 — rendering
 * "not found" for any of those tells the operator their data is gone when it
 * may be sitting on the other side of a cold isolate.
 */
export function isNotFoundError(error: unknown): boolean {
	return orpcErrorCode(error) === "NOT_FOUND";
}

/** What browsers throw when a request got no answer at all. */
const NO_ANSWER_MESSAGES = [
	"Failed to fetch",
	"Load failed",
	"NetworkError when attempting to fetch resource.",
];

/** Browser/transport texts that tell a person nothing. */
const RAW_TRANSPORT_MESSAGES = new Set([
	"Malformed Orpc Error Response",
	...NO_ANSWER_MESSAGES,
]);

/** The connection failed, so the server may or may not have done the work. */
export function isConnectionError(error: unknown): boolean {
	return error instanceof Error && NO_ANSWER_MESSAGES.includes(error.message);
}

/** Tedix gave no answer of its own: no connection, or a proxy's error page. */
export function isNoAnswerError(error: unknown): boolean {
	return (
		isConnectionError(error) ||
		(error as { name?: unknown } | null)?.name === "MalformedResponseError"
	);
}

export function isUnavailableRead(error: unknown): boolean {
	return (
		orpcErrorCode(error) === "SERVICE_UNAVAILABLE" ||
		(error as { status?: unknown } | null)?.status === 503 ||
		isNoAnswerError(error)
	);
}

/**
 * Human-readable failure text. Prefers the server's message, falls back to the
 * caller's phrase — never renders "undefined" or "[object Object]".
 */
export function errorMessage(
	error: unknown,
	fallback = "The request failed.",
): string {
	if (typeof error === "object" && error !== null) {
		const { name, message } = error as { name?: unknown; message?: unknown };
		// The RPC client may use the proxy response body as this error's message.
		if (name === "MalformedResponseError") return fallback;
		if (typeof message === "string" && message.trim().length > 0) {
			return RAW_TRANSPORT_MESSAGES.has(message) ? fallback : message;
		}
	}
	if (typeof error === "string" && error.trim().length > 0) {
		return RAW_TRANSPORT_MESSAGES.has(error) ? fallback : error;
	}
	return fallback;
}

/**
 * The server's own reasons behind a refusal, when the error carries them in
 * its `data`: skill validation issues (`errors`, `warnings`, or a nested
 * `validation`). Each line is "code: message (path)" so a person can act on
 * it instead of reading a bare "Skill validation failed".
 */
export function errorDetails(error: unknown): string[] {
	if (typeof error !== "object" || error === null) return [];
	const data = (error as { data?: unknown }).data;
	if (typeof data !== "object" || data === null) return [];
	const record = data as Record<string, unknown>;
	const nested =
		typeof record.validation === "object" && record.validation !== null
			? (record.validation as Record<string, unknown>)
			: null;
	const issues = [
		...(Array.isArray(record.errors) ? record.errors : []),
		...(Array.isArray(nested?.errors) ? nested.errors : []),
		...(Array.isArray(record.warnings) ? record.warnings : []),
		...(Array.isArray(nested?.warnings) ? nested.warnings : []),
	];
	return issues.flatMap((issue) => {
		if (typeof issue !== "object" || issue === null) return [];
		const { code, message, path } = issue as Record<string, unknown>;
		if (typeof message !== "string") return [];
		const prefix = typeof code === "string" ? `${code}: ` : "";
		const where = typeof path === "string" ? ` (${path})` : "";
		return [`${prefix}${message}${where}`];
	});
}

/** One use the server named when it refused to archive or delete a row. */
export type RowInUseDependent = { key: string; label: string };

/**
 * The uses listed by a `ROW_IN_USE` refusal, ready to show and to send back
 * as `acknowledgeDependents`. Empty for any other error.
 */
export function rowInUseDependents(error: unknown): RowInUseDependent[] {
	if (typeof error !== "object" || error === null) return [];
	const data = (error as { data?: unknown }).data;
	if (typeof data !== "object" || data === null) return [];
	const { code, dependents } = data as Record<string, unknown>;
	if (code !== "ROW_IN_USE" || !Array.isArray(dependents)) return [];
	return dependents.flatMap((dependent) => {
		if (typeof dependent !== "object" || dependent === null) return [];
		const { key, label } = dependent as Record<string, unknown>;
		return typeof key === "string" && typeof label === "string"
			? [{ key, label }]
			: [];
	});
}
