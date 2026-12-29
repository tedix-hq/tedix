import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { errorText } from "./format-trace-inspect";
import { workErrorReason } from "./work-error";
import type { BoardError } from "./work-identity";

/**
 * Detect an error envelope returned (not thrown) through native transport.
 *
 * Two distinct shapes reach here and BOTH must be caught, because a board list
 * that misses one renders it as an empty board — the caller then concludes there
 * is no work when the truth is "your arguments were rejected":
 *
 * 1. The oRPC contract error: a top-level string `code` plus (`defined` or a
 *    4xx/5xx `status`). A successful board payload never carries a string `code`.
 * 2. The MCP gateway's own rejection envelope, `{ ok: false, error: "<text>" }`,
 *    which is what an input-validation failure actually looks like. It carries no
 *    `code`, no `status` and no `defined`, so shape 1 cannot see it; without
 *    this, an over-limit `--limit` or an unknown project prints "No work items."
 */
export function boardErrorFromValue(value: unknown): BoardError | undefined {
	if (!isRecord(value)) return undefined;
	const retryAfter =
		typeof value.retryAfter === "number" &&
		Number.isFinite(value.retryAfter) &&
		value.retryAfter >= 0
			? value.retryAfter
			: undefined;
	if (value.ok === false) {
		const text =
			typeof value.error === "string"
				? value.error
				: typeof value.message === "string"
					? value.message
					: undefined;
		return {
			...(retryAfter !== undefined ? { retryAfter } : {}),
			...(typeof value.status === "number" ? { status: value.status } : {}),
			code: "GATEWAY_REJECTED",
			reason: workErrorReason(value),
			message: text ?? "gateway rejected the call",
		};
	}
	const code = typeof value.code === "string" ? value.code : undefined;
	const status = typeof value.status === "number" ? value.status : undefined;
	const message = typeof value.message === "string" ? value.message : undefined;
	const isError =
		code !== undefined &&
		(value.defined === true || (status !== undefined && status >= 400));
	if (!isError) return undefined;
	return {
		...(retryAfter !== undefined ? { retryAfter } : {}),
		...(code ? { code } : {}),
		reason: workErrorReason(value),
		...(status !== undefined ? { status } : {}),
		...(isRecord(value.data) ? { data: value.data } : {}),
		message: message ?? code ?? "board error",
	};
}

/** Name each refused field as `path: message`, never the raw issue array. */
function refusalText(error: z.ZodError): string {
	return error.issues
		.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
		.join("; ");
}

export function boardErrorFromException(error: unknown): BoardError {
	return {
		message:
			error instanceof z.ZodError ? refusalText(error) : errorText(error),
		reason: workErrorReason(error),
		...(isRecord(error) && typeof error.code === "string"
			? { code: error.code }
			: {}),
		...(isRecord(error) &&
		typeof error.retryAfter === "number" &&
		Number.isFinite(error.retryAfter) &&
		error.retryAfter >= 0
			? { retryAfter: error.retryAfter }
			: {}),
		...(isRecord(error) && typeof error.status === "number"
			? { status: error.status }
			: {}),
	};
}

/** Explain why a catalog row cannot be called, keeping the row's scope details. */
export function catalogRowRefusal(
	workspace: string,
	callable: string,
	row: unknown,
): string {
	if (!isRecord(row)) return `Native Work callable ${callable} is malformed`;
	const scopes = (value: unknown) =>
		Array.isArray(value)
			? value.filter((s): s is string => typeof s === "string")
			: [];
	const missing = scopes(row.missingScopes);
	const required = scopes(row.requiredScopes);
	const login = `run \`tedix login --workspace ${workspace}\` with a login that grants them.`;
	if (required.length === 0 && missing.length === 0)
		return `Native Work callable ${callable} is not authorized for this login; ${login}`;
	const needs = required.length > 0 ? ` needs ${required.join(", ")};` : "";
	const lacks =
		missing.length > 0
			? ` this login is missing ${missing.join(", ")}`
			: " this login does not grant them";
	return `Native Work callable ${callable}${needs}${lacks}; ${login}`;
}

export function isNativeSchemaError(error: unknown): boolean {
	const message =
		isRecord(error) && typeof error.message === "string"
			? error.message
			: errorText(error);
	const status = isRecord(error) ? error.status : undefined;
	return (
		/schema|invalid.?params|validation|unknown tool|tool (?:\S+ )?not found|method not found/i.test(
			message,
		) &&
		(status === undefined ||
			(typeof status === "number" && status >= 400 && status < 500))
	);
}
