import type { AgentFailure, AgentFailureKind } from "./agent-adapter";
import { AgentUnavailable } from "./agent-unavailable";

const statementFailure = /Failed to execute statement/i;
const statementSources = [
	"T3 provider turn",
	"T3 thread status",
	"T3 server",
	"Agent command",
	"OpenCode",
	"Agent host",
] as const;
type StatementSource = (typeof statementSources)[number];

const statementCauses = [
	[
		/\bSQLITE_BUSY(?:_RECOVERY|_SNAPSHOT|_TIMEOUT)?\b|database (?:is )?busy/i,
		"The SQLite database was busy.",
	],
	[
		/\bSQLITE_LOCKED(?:_SHAREDCACHE|_VTAB)?\b|database (?:table )?is locked/i,
		"The SQLite database was locked.",
	],
	[
		/\bSQLITE_FULL\b|database or disk is full/i,
		"The SQLite database or disk was full.",
	],
	[
		/\bSQLITE_READONLY(?:_[A-Z]+)?\b|attempt to write a readonly database/i,
		"The SQLite database rejected a write to read-only storage.",
	],
	[
		/\bSQLITE_IOERR(?:_[A-Z]+)?\b|disk I\/O error/i,
		"SQLite reported a storage I/O error.",
	],
	[
		/\bSQLITE_CONSTRAINT(?:_[A-Z]+)?\b|constraint failed/i,
		"SQLite rejected the statement because a constraint failed.",
	],
] as const;

/** Use only at a host error boundary. Never relay raw SQL, arguments or stderr. */
export function sessionStatementFailure(
	message: string,
	source?: StatementSource,
	reported = false,
): string | undefined {
	if (!reported && !statementFailure.test(message)) return;
	const emitter =
		source ??
		statementSources.find((name) =>
			message.startsWith(`${name} reported: Failed to execute statement.`),
		) ??
		"Agent host";
	const cause = statementCauses.find(
		([pattern, detail]) => pattern.test(message) || message.endsWith(detail),
	)?.[1];
	return `${emitter} reported: Failed to execute statement. ${cause ?? "The database cause was not reported. Check the host and provider logs for this run."}`;
}
export const credentialExpired =
	/\b(?:(?:credentials?|token|session)[ _-](?:(?:has|have|is|are) )?expired|expired[ _-]?(?:credentials?|token|session))\b/i;

const kinds = new Set<AgentFailureKind>([
	"auth",
	"quota",
	"rate_limit",
	"unavailable",
	"session_store_unavailable",
	"transport_interrupted",
	"transient",
	"invalid",
	"fatal",
]);

export function redactAgentMessage(message: string) {
	return message
		.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
		.replace(
			/\b(api[_-]?key|token|password|secret|authorization)\b["']?\s*[:=]\s*["']?[^\s,"';]+/gi,
			"$1=[redacted]",
		)
		.replace(/https?:\/\/[^\s]+/gi, "[redacted URL]")
		.replace(/\b(?:sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[redacted]")
		.slice(0, 500);
}

export function agentFailure(
	error: unknown,
	phase: AgentFailure["phase"],
): AgentFailure {
	const fields =
		error && typeof error === "object"
			? (error as Record<string, unknown>)
			: {};
	const status = fields.status ?? fields.statusCode;
	const code = fields.code;
	const syscall = String(fields.syscall ?? "");
	let kind: AgentFailureKind;
	if (error instanceof AgentUnavailable) kind = "unavailable";
	else if (kinds.has(fields.kind as AgentFailureKind))
		kind = fields.kind as AgentFailureKind;
	else if (status === 401 || status === 403) kind = "auth";
	else if (code === "insufficient_quota" || code === "QUOTA_EXCEEDED")
		kind = "quota";
	else if (status === 429) kind = "rate_limit";
	else if (
		["ETIMEDOUT", "ECONNREFUSED", "ECONNRESET"].includes(String(code)) ||
		(code === "ENOENT" && !syscall.startsWith("spawn")) ||
		status === 503 ||
		status === 504
	)
		kind = "unavailable";
	else if (typeof status === "number" && status >= 500) kind = "transient";
	else if (typeof status === "number" && status >= 400) kind = "invalid";
	else {
		const message = error instanceof Error ? error.message : String(error);
		kind = /unauthenticated|unauthorized|sign.?in|authentication/i.test(message)
			? "auth"
			: /quota|usage limit|insufficient.credit/i.test(message)
				? "quota"
				: /rate.limit|too many requests/i.test(message)
					? "rate_limit"
					: /timed? ?out|unreachable|unavailable/i.test(message)
						? "unavailable"
						: /temporar|try again/i.test(message)
							? "transient"
							: "fatal";
	}
	const retryAt =
		typeof fields.retryAt === "number" && Number.isFinite(fields.retryAt)
			? fields.retryAt
			: undefined;
	return {
		kind,
		retryable: [
			"quota",
			"rate_limit",
			"unavailable",
			"transport_interrupted",
			"transient",
		].includes(kind),
		...(retryAt !== undefined && { retryAt }),
		phase,
		message: redactAgentMessage(
			error instanceof Error ? error.message : String(fields.message ?? error),
		),
	};
}
