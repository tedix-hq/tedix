import { createLogger } from "@tedix/worker-kit/logger";

const logger = createLogger<{
	operation: string;
	query: string;
	dbMessage: string;
	sqlState: string;
	dbCode: string;
	errorName: string;
	driverCode: string;
	parameter: number;
	column: string;
	elapsedMs: number;
	attempt: number;
	timedOut: boolean;
	procedure: string;
}>({ component: "db.query" });

type QueryError = Error & { code?: unknown; column?: unknown; where?: unknown };
const reported = new WeakSet<Error>();

function* causes(error: unknown): Generator<QueryError> {
	for (let depth = 0; error instanceof Error && depth < 8; depth++) {
		yield error;
		error = error.cause;
	}
}

export function hasLoggedQueryFailure(error: unknown): boolean {
	for (const cause of causes(error)) if (reported.has(cause)) return true;
	return false;
}

// SQLSTATE alone cannot make arbitrary server text safe: e.g. 22P02 echoes
// the invalid value, and a trigger can put row contents in its primary message.
const PG_SCHEMA_ERROR =
	/^(?:(?:column|relation|table|type|schema|constraint) "[a-z_][\w$.]*"(?: of relation "[a-z_][\w$.]*")? does not exist|column (?:[a-z_][\w$]*\.)?[a-z_][\w$]* does not exist|column reference "[a-z_][\w$.]*" is ambiguous|(?:duplicate key value violates unique constraint|violates not-null constraint) "[a-z_][\w$.]*"|null value in column "[a-z_][\w$.]*" of relation "[a-z_][\w$.]*" violates not-null constraint)$/i;
const PG_TYPE_MISMATCH_PREFIX = /^column "[a-z_][\w$.]*" is of type /i;

function isPgTypeMismatch(message: string): boolean {
	const prefix = PG_TYPE_MISMATCH_PREFIX.exec(message);
	if (!prefix) return false;
	const types = message.slice(prefix[0].length);
	// The separator contains characters also allowed in type names. Validate
	// the whole tail once rather than retrying the suffix at every separator.
	return (
		/^[a-z_][\w. [\]]*$/i.test(types) &&
		/ but expression is of type [a-z_]/i.test(types)
	);
}

const PG_PARAMETER_ERROR =
	/^(?:could not determine data type of parameter|inconsistent types deduced for parameter) \$(\d+)$/;
const PG_INVALID_INPUT = /^invalid input syntax for type ([a-z_][\w. ]*): /i;
const D1_SCHEMA_ERROR =
	/^(?:(?:no such (?:column|table)|(?:UNIQUE|NOT NULL) constraint failed): [\w$.]+(?:, [\w$.]+)*|(?:FOREIGN KEY|CHECK) constraint failed|Column not found \([\w$.]+\))(?: at offset \d+)?$/i;
const D1_INFRA_ERROR =
	/^(?:D1 DB is overloaded(?:\. Please try again later\.)?|D1 DB storage operation exceeded timeout|database is locked|database reset|internal error|Network connection lost|query timed out|storage caused object to be reset|reset because its code was updated)$/i;
// Hyperdrive's own errors carry SQLSTATE 58000 and fixed texts without data.
const HYPERDRIVE_ERROR =
	/^(?:Internal error\.?|Failed to acquire a connection from the pool\.?|Timed out while waiting for an open slot in the pool\.?|Server connection attempt failed: [a-z_]+)$/i;
const DB_IDENTIFIER = /^[a-z_][\w$.]{0,127}$/i;
// Fixed postgres.js, Hyperdrive socket and Node network codes; their values carry no data.
const DRIVER_CODES = new Set([
	"CONNECTION_CLOSED",
	"CONNECTION_ENDED",
	"CONNECTION_DESTROYED",
	"CONNECT_TIMEOUT",
	"MAX_PARAMETERS_EXCEEDED",
	"SASL_SIGNATURE_MISMATCH",
	"AUTH_TYPE_NOT_IMPLEMENTED",
	"MESSAGE_NOT_SUPPORTED",
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EAI_AGAIN",
]);
const ERROR_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const PG_POOL_WAIT_TIMEOUT = "timeout exceeded when trying to connect";
const PG_CONNECT_TIMEOUT = "Connection terminated due to connection timeout";

/** Fixed driver errors for a disconnected or unavailable Postgres connection. */
export function isPostgresDisconnect(error: unknown): boolean {
	for (const { code, message } of causes(error)) {
		if (
			message === PG_POOL_WAIT_TIMEOUT ||
			message === PG_CONNECT_TIMEOUT ||
			message === "Connection terminated unexpectedly" ||
			message ===
				"Client has encountered a connection error and is not queryable" ||
			/^Network connection lost\.?$/.test(message) ||
			(typeof code === "string" &&
				/^(?:08[0-9A-Z]{3}|57P0[123]|58000|ECONNRESET|EPIPE)$/.test(code))
		)
			return true;
	}
	return false;
}

// Fixed node-postgres and pg-pool texts that carry no data. A query sent after
// its scope closed the pool fails with the first one.
const PG_CLIENT_ERRORS = new Set([
	"Cannot use a pool after calling end on the pool",
	"Client was closed and is not queryable",
	"Client has encountered a connection error and is not queryable",
	"Connection terminated",
	"Connection terminated unexpectedly",
	"Query read timeout",
]);

function diagnostics(error: unknown, timedOut: boolean) {
	if (timedOut) return { dbMessage: "D1 identity read timed out" };
	let d1: { dbMessage: string; dbCode?: string } | undefined;
	let driver: { errorName?: string; driverCode: string } | undefined;
	let errorName: string | undefined;
	for (const cause of causes(error)) {
		const { code, message, column, where } = cause;
		// A subclass that does not set name still reports "Error"; prefer its class.
		const className: unknown = cause.constructor?.name;
		const name =
			typeof className === "string" &&
			className !== "Error" &&
			ERROR_NAME.test(className)
				? className
				: ERROR_NAME.test(cause.name)
					? cause.name
					: undefined;
		errorName = name ?? errorName;
		if (!driver && typeof code === "string" && DRIVER_CODES.has(code))
			driver = { errorName: name, driverCode: code };
		if (typeof message !== "string") continue;
		// pg-pool's own wait timeout: the query never reached Postgres.
		if (message === PG_POOL_WAIT_TIMEOUT)
			return { dbMessage: "Postgres pool wait timed out" };
		// pg-pool's own connect timeout: the socket never finished its handshake.
		if (message === PG_CONNECT_TIMEOUT)
			return { dbMessage: "Postgres connect timed out" };
		if (PG_CLIENT_ERRORS.has(message))
			return { dbMessage: message, errorName: name };
		if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
			const safeMessage =
				PG_PARAMETER_ERROR.test(message) ||
				PG_SCHEMA_ERROR.test(message) ||
				isPgTypeMismatch(message) ||
				(code === "58000" && HYPERDRIVE_ERROR.test(message));
			const invalidInput =
				code === "22P02" && PG_INVALID_INPUT.exec(message)?.[0];
			const parameter =
				PG_PARAMETER_ERROR.exec(message)?.[1] ??
				(typeof where === "string"
					? /^(?:unnamed portal|portal "[^"]*") parameter \$(\d+)\b/.exec(
							where,
						)?.[1]
					: undefined);
			const namedColumn = safeMessage
				? /\bcolumn (?:"([\w$.]+)"|([\w$.]+) does not exist)/i.exec(message)
				: undefined;
			return {
				sqlState: code,
				dbCode: code,
				dbMessage: safeMessage
					? message.slice(0, 500)
					: invalidInput
						? `${invalidInput}[redacted]`
						: "Postgres error message omitted",
				parameter: parameter ? Number(parameter) : undefined,
				column:
					typeof column === "string" && DB_IDENTIFIER.test(column)
						? column
						: (namedColumn?.[1] ?? namedColumn?.[2]),
			};
		}
		const driverCode = /^(D1_[A-Z_]+|SQLITE_[A-Z_]+):\s*/.exec(message);
		const sqliteCode = /:\s*(SQLITE_[A-Z_]+)$/.exec(message);
		const reason = message
			.replace(/^(?:(?:D1|SQLITE)_[A-Z_]+:\s*)+/, "")
			.replace(/:\s*SQLITE_[A-Z_]+$/, "");
		if (D1_SCHEMA_ERROR.test(reason) || D1_INFRA_ERROR.test(reason)) {
			d1 = {
				dbMessage: reason.slice(0, 500),
				dbCode: sqliteCode?.[1] ?? driverCode?.[1] ?? d1?.dbCode,
			};
		} else if (driverCode && !d1) {
			d1 = { dbMessage: "D1 error message omitted", dbCode: driverCode[1] };
		}
	}
	// The raw message of an unrecognized error may echo data; name its class instead.
	return (
		d1 ?? {
			dbMessage: "Database error message omitted",
			errorName: driver?.errorName ?? errorName,
			driverCode: driver?.driverCode,
		}
	);
}

// Keep plain double-quoted identifiers (Drizzle quotes every table and column)
// and stop before inline data or comments. Any other quote, such as a string
// literal or a malformed identifier, ends the shape.
const SQL_VALUE_START =
	/("[a-z_][\w$]{0,62}")|--|\/\*|['"`\[]|\$(?:[a-z_]\w*)?\$|(?<!\$)\b\d|\.\d/gi;

function queryShape(text: string | undefined): string | undefined {
	if (text === undefined) return undefined;
	let end = text.length;
	for (const match of text.matchAll(SQL_VALUE_START)) {
		if (match[1]) continue;
		end = match.index;
		break;
	}
	return text.slice(0, end).replace(/\s+/g, " ").trim().slice(0, 200);
}

export function logQueryFailure(
	error: unknown,
	operation: string,
	fields: {
		text?: string;
		elapsedMs?: number;
		attempt?: number;
		timedOut?: boolean;
		/** The request, job or queue that issued the query. */
		procedure?: string;
	} = {},
): void {
	if (error instanceof Error) reported.add(error);
	const { text, ...timing } = fields;
	logger.error("[DB] query failed", {
		event: "db.query.failed",
		operation,
		query: queryShape(text),
		...diagnostics(error, fields.timedOut ?? false),
		...timing,
	});
}

/** A read ran past its budget and the caller served its last known value instead. */
export function logQueryFallbackServed(
	operation: string,
	fields: { elapsedMs: number; attempt: number },
): void {
	logger.warn("[DB] read over budget; served last known value", {
		event: "db.query.fallback_served",
		operation,
		...fields,
	});
}

/** A query is being retried on a fresh connection after a connection-level error. */
export function logConnectRetry(error: unknown, text?: string): void {
	const message = error instanceof Error ? error.message : undefined;
	logger.warn("[DB] query retried after a connection error", {
		event: "db.query.connect_retried",
		operation: "postgres.query",
		...(message === PG_CONNECT_TIMEOUT || message === PG_POOL_WAIT_TIMEOUT
			? {
					dbMessage:
						message === PG_CONNECT_TIMEOUT
							? "Postgres connect timed out"
							: "Postgres queue wait timed out",
				}
			: { query: queryShape(text), ...diagnostics(error, false) }),
	});
}

/**
 * Postgres cancelled a statement at the statement_timeout its own batch set
 * (SQLSTATE 57014). The caller chose that budget and handles the cancellation,
 * so this is a budget outcome, not a failed query.
 */
export function isOwnStatementTimeout(
	error: unknown,
	batchSql: readonly string[],
): boolean {
	if (
		!batchSql.some((text) => /set_config\(\s*'statement_timeout'/i.test(text))
	)
		return false;
	return isStatementTimeout(error);
}

export function isStatementTimeout(error: unknown): boolean {
	for (const cause of causes(error))
		if (
			cause.code === "57014" &&
			cause.message === "canceling statement due to statement timeout"
		)
			return true;
	return false;
}

export function logQueryBudgetExceeded(
	error: unknown,
	operation: string,
	text: string | undefined,
	procedure?: string,
): void {
	if (error instanceof Error) reported.add(error);
	logger.warn("[DB] query stopped at its time budget", {
		event: "db.query.budget_exceeded",
		operation,
		procedure,
		query: queryShape(text),
		sqlState: "57014",
	});
}
