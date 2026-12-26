/**
 * oRPC Base Setup
 * Core oRPC configuration with context, error handling, and middleware
 */

/// <reference path="../../worker-configuration.d.ts" />

import {
	D1ReadTimeoutError,
	isPostgresUnavailable,
	isTransientD1ReadError,
} from "@tedix/db/utils/d1-retry";
import { ORPCError, os } from "@orpc/server";
import { tracing } from "@tedix/worker-kit/tracing";
import { requestCorrelation } from "./request-correlation";
import { isDurableObjectResetError } from "../lib/durable-object-reset";
import { safeErrorMetadata } from "../lib/safe-log-metadata";
import {
	assertFleetAuthorityAvailable,
	FleetAuthorityUnavailableError,
} from "../lib/fleet-authority";
import { auditGatewayInputRejection } from "./gateway-input-validation";

// Kernel Durable Objects import ./context directly to keep startup evaluation small.
import { type BaseContext, createContext } from "./context";

export type { BaseContext } from "./context";
export { createContext };

// =============================================================================
// CONTEXT
// =============================================================================

// =============================================================================
// ERROR HANDLING
// =============================================================================

/**
 * Error codes for API responses.
 *
 * Every value MUST be a key of oRPC's `COMMON_ORPC_ERROR_DEFS`. oRPC resolves
 * the HTTP status as `status ?? COMMON_ORPC_ERROR_DEFS[code]?.status ?? 500`,
 * so a code outside that table silently becomes a 500 no matter what the
 * contract's `.errors()` map declares — and the declared/actual status
 * mismatch also makes `isDefinedError()` return false for it.
 *
 * Do not invent codes here. If a new one is needed, pick the matching oRPC
 * standard code (`METHOD_NOT_SUPPORTED`, `TIMEOUT`, `PRECONDITION_FAILED`,
 * `PAYLOAD_TOO_LARGE`, `NOT_IMPLEMENTED`, `GATEWAY_TIMEOUT`, …).
 */
export const ErrorCodes = {
	// Client errors (4xx)
	BAD_REQUEST: "BAD_REQUEST",
	UNAUTHORIZED: "UNAUTHORIZED",
	FORBIDDEN: "FORBIDDEN",
	NOT_FOUND: "NOT_FOUND",
	CONFLICT: "CONFLICT",
	PRECONDITION_FAILED: "PRECONDITION_FAILED",
	UNPROCESSABLE_CONTENT: "UNPROCESSABLE_CONTENT",
	TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS",

	// Server errors (5xx)
	INTERNAL_SERVER_ERROR: "INTERNAL_SERVER_ERROR",
	BAD_GATEWAY: "BAD_GATEWAY",
	SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * Which of the above are the caller's fault (4xx) rather than ours (5xx).
 *
 * Used only to pick a log level. This is a code set rather than a status
 * comparison because oRPC v2's `ORPCError` no longer carries a `status` field —
 * the HTTP status is resolved by the handler codec from the code, and neither
 * `COMMON_ORPC_ERROR_DEFS` nor `fallbackORPCErrorStatus` is exported any more.
 * Classifying by code needs no internals and is exact, since `ErrorCodes` is a
 * closed set.
 */
export const CLIENT_ERROR_CODES: ReadonlySet<string> = new Set([
	ErrorCodes.BAD_REQUEST,
	ErrorCodes.UNAUTHORIZED,
	ErrorCodes.FORBIDDEN,
	ErrorCodes.NOT_FOUND,
	ErrorCodes.CONFLICT,
	ErrorCodes.PRECONDITION_FAILED,
	ErrorCodes.UNPROCESSABLE_CONTENT,
	ErrorCodes.TOO_MANY_REQUESTS,
]);

/**
 * Create a typed oRPC error
 */
export function createError(
	code: ErrorCode,
	message: string,
	cause?: unknown,
): ORPCError<ErrorCode, undefined> {
	return new ORPCError(code, { message, cause });
}

const SAFE_REASON = /^[a-z][a-z0-9_]{2,63}$/;
const SAFE_REASON_DETAIL = /^[A-Za-z0-9_:]{1,64}$/;

/**
 * A typed error carrying a stable machine reason in `error.data.reason`: a
 * fixed lowercase snake_case token, never free text, identifiers or secrets.
 * `tedix.api.procedure` log lines print it, so failures that share an oRPC
 * code can be told apart while the message stays redacted. The client sees the
 * reason in `error.data`.
 */
export function createReasonedError(
	code: ErrorCode,
	reason: string,
	message: string,
	cause?: unknown,
): ORPCError<ErrorCode, { reason: string }> {
	return new ORPCError(code, { message, cause, data: { reason } });
}

/**
 * A 503 that names its branch on the `tedix.api.procedure` log line, where
 * the message itself is redacted. Reason and detail are fixed, non-secret
 * identifiers; the client sees only the message.
 */
export function createUnavailableError(
	reason: string,
	message: string,
	reasonDetail?: string,
): ORPCError<ErrorCode, undefined> {
	return createError(ErrorCodes.SERVICE_UNAVAILABLE, message, {
		reason,
		...(reasonDetail ? { reasonDetail } : {}),
	});
}

/** The reason an error carries in `data` or `cause`, if it is a short machine token. */
function errorReason(error: unknown) {
	if (!(error instanceof ORPCError)) return {};
	const source = [error.data, error.cause].find(
		(value) =>
			value &&
			typeof value === "object" &&
			typeof (value as { reason?: unknown }).reason === "string" &&
			SAFE_REASON.test((value as { reason: string }).reason),
	) as { reason: string; reasonDetail?: unknown } | undefined;
	if (!source) return {};
	const { reason, reasonDetail } = source;
	return {
		reason,
		...(typeof reasonDetail === "string" &&
		SAFE_REASON_DETAIL.test(reasonDetail)
			? { reasonDetail }
			: {}),
	};
}

/**
 * A typed error whose details the client can read as `error.data`, for
 * example a lifecycle rule the page explains. Server callers keep reading
 * `error.cause`. Pass only details that are safe to show the caller.
 */
export function createErrorWithData<
	TData extends Record<string, unknown>,
	TCode extends ErrorCode,
>(code: TCode, message: string, data: TData): ORPCError<TCode, TData> {
	return new ORPCError(code, { message, cause: data, data });
}

export function isAuthInfrastructureError(
	error: unknown,
): error is ORPCError<"SERVICE_UNAVAILABLE", undefined> {
	return (
		error instanceof ORPCError && error.code === ErrorCodes.SERVICE_UNAVAILABLE
	);
}

// =============================================================================
// BASE PROCEDURES
// =============================================================================

/**
 * Base builder for this app's shared middlewares.
 *
 * Nothing is implemented from `base` — every live procedure comes from
 * `implement(contract)`, and contracts carry their own `.errors(baseErrors)`
 * from `@tedix/api-contract/errors`. `base` exists only so the middlewares
 * below share one typed `BaseContext`, so it deliberately declares no error map
 * of its own: a second, divergent map here reached no procedure and only
 * invited drift from the contract-side one.
 */
export const base = os.$context<BaseContext>();

/** Fail before a fleet-commercial handler can read provider secrets or tables. */
export function requireFleetAuthority(env: BaseContext["env"]): void {
	try {
		assertFleetAuthorityAvailable(env);
	} catch (error) {
		if (error instanceof FleetAuthorityUnavailableError) {
			throw createReasonedError(
				error.reason === "disabled"
					? ErrorCodes.NOT_FOUND
					: ErrorCodes.SERVICE_UNAVAILABLE,
				error.reason === "disabled"
					? "fleet_authority_disabled"
					: "fleet_authority_unavailable",
				error.message,
			);
		}
		throw error;
	}
}

export const withFleetAuthority = base.middleware(async ({ context, next }) => {
	requireFleetAuthority(context.env);
	return next({ context });
});

// =============================================================================
// AUTHENTICATION REQUEST HANDLER (FOR HONO-LEVEL PRE-AUTH)
// =============================================================================

/**
 * Shared logging middleware for contract procedures
 * Logs procedure calls with timing (development only for non-errors)
 * Use this in contract-based routers for consistent logging
 */
/**
 * Procedure call logging, as a handler client interceptor.
 *
 * This deliberately is NOT a middleware. As `` it had to be
 * applied per procedure — 725 call sites — and it silently missed whatever it
 * was ordered after: routers that chained `withPermission` before it never
 * logged a permission denial at all, while routers that chained it first did.
 * Registered once on the handler it covers every procedure uniformly, and it
 * also sees input-validation rejections, which happen in the procedure client
 * outside the middleware chain and so were previously never logged.
 *
 * Failure severity is split so that broader coverage does not mean noisier
 * production logs: an expected client error (4xx) warns, everything else —
 * 5xx and non-oRPC throws — is a real error and is logged in every
 * environment.
 */
export async function logProcedureCall(options: {
	context: BaseContext;
	path: readonly string[];
	input?: unknown;
	next: () => Promise<unknown>;
}): Promise<unknown> {
	const { context, path, next } = options;
	const isDev = context.env.ENVIRONMENT === "development";
	const route = path.join(".");
	const measuresSessionAuth =
		route === "externalAgentIdentity.resolveSessionAuth";
	// Keep the full-panel latency sample distinct from cheaper projections.
	const input = options.input;
	const view =
		input && typeof input === "object" && "view" in input
			? input.view
			: undefined;
	const attentionView =
		route === "workAgentSessions.attention"
			? view === "activity" || view === "filing-count"
				? view
				: "panel"
			: undefined;
	const start = Date.now();
	const before = context.dbMetrics ? { ...context.dbMetrics } : undefined;
	const correlation = requestCorrelation(context.headers);
	const metrics = () => {
		const current = context.dbMetrics;
		return {
			event: "tedix.api.procedure",
			procedure: route,
			durationMs: Date.now() - start,
			...correlation,
			...(measuresSessionAuth && { serverTiming: context.serverTiming }),
			...(attentionView && { attentionView }),
			...(current && before
				? {
						d1Queries: current.queries - before.queries,
						d1KnownRowsRead: current.rowsRead - before.rowsRead,
						d1KnownRowsWritten: current.rowsWritten - before.rowsWritten,
						d1QueriesWithoutMeta: current.withoutMeta - before.withoutMeta,
					}
				: {}),
		};
	};
	const sampled =
		!isDev &&
		!attentionView &&
		(measuresSessionAuth || Boolean(context.dbMetrics)) &&
		Math.random() < 0.01;
	if (isDev) console.log(`[oRPC] ${route} - Started`);

	try {
		// Workers custom spans are beta: names and attributes are diagnostic only,
		// never an SLO gate or a proof artifact. The contract path is a fixed
		// procedure name; no input, token, or response body enters the span.
		const result = await tracing.enterSpan("tedix.api.orpc", async (span) => {
			span.setAttribute("tedix.orpc.procedure", route);
			return next();
		});
		if (isDev)
			console.log(`[oRPC] ${route} - Completed in ${Date.now() - start}ms`);
		else {
			const current = metrics();
			// Heavy calls are always logged so D1 overload bursts can be traced to
			// their callers; 1% sampling misses the few calls that cause them.
			const heavy =
				(current.d1Queries ?? 0) >= 25 ||
				(current.d1KnownRowsRead ?? 0) >= 5_000 ||
				current.durationMs >= 2_000;
			if (attentionView || sampled || (heavy && context.dbMetrics))
				console.log("[oRPC] procedure", {
					...current,
					status: "ok",
					code: "OK",
					sampleRate: sampled ? 0.01 : 1,
					...(heavy ? { heavy: true } : {}),
				});
		}
		return result;
	} catch (error) {
		await auditGatewayInputRejection(context, path, error);
		const duration = Date.now() - start;
		const message = `[oRPC] ${route} - Failed in ${duration}ms:`;
		const isClientError =
			error instanceof ORPCError && CLIENT_ERROR_CODES.has(error.code);
		const input = options.input;
		const workItemId =
			route === "workItems.updateSpecification" &&
			error instanceof ORPCError &&
			error.code === ErrorCodes.CONFLICT &&
			typeof input === "object" &&
			input !== null &&
			"id" in input &&
			typeof input.id === "string" &&
			/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.id)
				? input.id.toLowerCase()
				: undefined;
		// Which kind of update lost, so a recurring CONFLICT names its caller:
		// a runner's routing move, a version-fenced edit or an unfenced edit.
		const specificationConflict =
			workItemId && error instanceof ORPCError && typeof input === "object"
				? {
						conflict:
							typeof error.data === "object" &&
							error.data !== null &&
							"currentWorkItemVersion" in error.data
								? "stale_version"
								: "refused",
						update:
							input && "idleReassignment" in input
								? "idle_reassignment"
								: input && "expectedWorkItemVersion" in input
									? "versioned_edit"
									: "edit",
					}
				: {};
		const databaseUnavailable =
			error instanceof D1ReadTimeoutError ||
			isTransientD1ReadError(error) ||
			isPostgresUnavailable(error);
		// A deploy or storage reset kills the Durable Object incarnation; a retry
		// reaches the new one.
		const objectReset =
			!databaseUnavailable && isDurableObjectResetError(error);
		const unavailableReason = databaseUnavailable
			? "database_unavailable"
			: objectReset
				? "durable_object_reset"
				: undefined;
		const metadata = {
			...(await safeErrorMetadata(error)),
			...validationIssuePaths(error),
			...(unavailableReason
				? { reason: unavailableReason }
				: errorReason(error)),
			...metrics(),
			...(workItemId ? { workItemId, ...specificationConflict } : {}),
			status: "error",
			code: unavailableReason
				? ErrorCodes.SERVICE_UNAVAILABLE
				: error instanceof ORPCError
					? error.code
					: ErrorCodes.INTERNAL_SERVER_ERROR,
			sampleRate: 1,
		};
		if (isClientError) {
			console.warn(message, metadata);
		} else {
			console.error(message, metadata);
		}
		if (databaseUnavailable)
			throw createReasonedError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"database_unavailable",
				"Database temporarily unavailable; retry shortly",
				{ traceId: correlation.traceId },
			);
		if (objectReset)
			throw createReasonedError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"durable_object_reset",
				"Service temporarily unavailable; retry shortly",
				{ traceId: correlation.traceId },
			);
		throw error;
	}
}

// =============================================================================
// OUTPUT VALIDATION OPT-OUT
// =============================================================================

/**
 * Strip runtime Zod output validation from a procedure.
 *
 * oRPC runs each output schema's `["~standard"].validate(output)` on every
 * response. For high-volume read endpoints returning trusted D1 data, this is
 * unnecessary overhead. This helper flips the procedure's first-class
 * `disableOutputValidation` config flag so the executor's output-validation
 * loop is skipped entirely (`if (!procedure["~orpc"].disableOutputValidation)`
 * in @orpc/server's `executeProcedureInternal`).
 *
 * Type safety is preserved: the contract's `.output(schema)` still infers
 * the correct TypeScript return type for clients, and the schema is still used
 * for OpenAPI generation. Only the runtime Zod parse is skipped.
 *
 * Usage — wrap the procedure *before* passing it to `.router()`:
 * ```ts
 * export const myRouter = os.router({
 *   list: skipOutputValidation(listProcedure),
 *   get: skipOutputValidation(getProcedure),
 *   create: createProcedure, // keep validation on writes
 * });
 * ```
 *
 * ONLY use on read endpoints that return trusted data (D1 queries).
 * Keep output validation ON for write endpoints and any endpoint that
 * transforms or processes user input in the response.
 *
 * WARNING: This patches oRPC internals (`~orpc`). Verify after oRPC upgrades.
 * Tested with @orpc/server 2.0.0-beta.23. oRPC v2 renamed the singular
 * `outputSchema` internal to a plural `outputSchemas` array and gates
 * validation on the `disableOutputValidation` config flag (not on the schema's
 * presence), so setting a stale singular `outputSchema` key is a silent no-op —
 * clearing the array would also desync the middlewares' `outputSchemasLengthAtUse`
 * snapshots. Set the config flag instead.
 */
export function skipOutputValidation<T>(procedure: T): T {
	const proto = Object.getPrototypeOf(procedure);
	const patched = Object.create(proto);
	Object.assign(patched, procedure);
	const internal = (procedure as any)["~orpc"];
	if (internal) {
		patched["~orpc"] = { ...internal, disableOutputValidation: true };
	}
	return patched as T;
}

/**
 * Log only paths and codes. Each `[n]` identifies a Zod union alternative,
 * and the ten-entry limit applies across all branches after expansion.
 */
function validationIssuePaths(error: unknown): {
	validationIssues?: { path: string; code: string }[];
} {
	const issues = (error as { cause?: { issues?: unknown } })?.cause?.issues;
	if (!Array.isArray(issues)) return {};
	const limit = 10;
	const validationIssues: { path: string; code: string }[] = [];
	function collect(branchIssues: unknown[], prefix: string) {
		for (const issue of branchIssues) {
			if (validationIssues.length >= limit) return;
			const { path, code, errors } = issue as {
				path?: unknown[];
				code?: unknown;
				errors?: unknown;
			};
			const field = Array.isArray(path)
				? path.map((part) => String(part).slice(0, 60)).join(".")
				: "";
			const qualifiedPath =
				prefix && field ? `${prefix}.${field}` : prefix || field;
			if (code === "invalid_union" && Array.isArray(errors)) {
				const before = validationIssues.length;
				for (const [index, branch] of errors.entries()) {
					if (validationIssues.length >= limit) return;
					if (Array.isArray(branch))
						collect(branch, `${qualifiedPath}[${index}]`);
				}
				if (validationIssues.length > before) continue;
			}
			validationIssues.push({
				path: qualifiedPath,
				code: String(code ?? "").slice(0, 40),
			});
		}
	}
	collect(issues, "");
	return { validationIssues };
}
