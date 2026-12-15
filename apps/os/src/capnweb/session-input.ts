import {
	CancelHomeRunInputSchema,
	RespondHomeApprovalInputSchema,
} from "@tedix/api-contract/schemas/kernel-run-control";
import { ReadHomeRunEventsInputSchema } from "@tedix/api-contract/schemas/kernel-run-trace";
import { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import { CAPN_MAX_CURSOR_RUNS, type CapnStreamCursor } from "./contract";
import { CapnRequestError } from "./request-error";

// -----------------------------------------------------------------------------
// Validation helpers — zod schemas from @tedix/api-contract where they exist;
// derived slices otherwise (apps/os deliberately declares no direct zod dep).
// -----------------------------------------------------------------------------

export type ParseResult<T> =
	| { success: true; data: T }
	| { success: false; error: unknown };
export interface SafeParser<T> {
	safeParse(value: unknown): ParseResult<T>;
}

/** Non-empty string, reused for conversation ids, run ids, idempotency keys. */
export const NonEmptyStringSchema: SafeParser<string> =
	CancelHomeRunInputSchema.shape.runId;
/** Optional non-negative integer offset — the readRunEvents offset shape. */
const OffsetSchema: SafeParser<number | undefined> =
	ReadHomeRunEventsInputSchema.shape.offset;
/**
 * Browser-facing enqueue payload: the canonical input minus the fields this
 * root pins itself (conversation from the cap, org from the host tenant
 * header, idempotency key as an explicit argument).
 */
export const EnqueueInputSchema = EnqueueHomeMessageInputSchema.omit({
	organizationId: true,
	conversationId: true,
	idempotencyKey: true,
});
/** Approval params: canonical input minus the host-asserted organization. */
const [resumeApprovalBranch, decideApprovalBranch] =
	RespondHomeApprovalInputSchema.options;
export const RespondApprovalParamsSchema = resumeApprovalBranch
	.omit({ organizationId: true })
	.or(decideApprovalBranch.omit({ organizationId: true }));
export const CancelReasonSchema: SafeParser<string | undefined> =
	CancelHomeRunInputSchema.shape.reason;

/**
 * Structural parse of the wire cursor. `null`/`undefined` is the legitimate
 * "I have nothing yet" value — the client never invents a sentinel offset, so
 * `readRunEvents`' `nonnegative()` offset shape has nothing to reject.
 */
export function parseCursor(value: unknown): CapnStreamCursor | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new CapnRequestError(
			"Invalid cursor: expected {runId, offset} or null",
		);
	}
	const candidate = value as {
		runId?: unknown;
		offset?: unknown;
		runs?: unknown;
	};
	const runId = parseOrThrow(
		NonEmptyStringSchema,
		candidate.runId,
		"cursor.runId",
	);
	const offset = parseOrThrow(OffsetSchema, candidate.offset, "cursor.offset");
	if (offset === undefined) {
		throw new CapnRequestError(
			"Invalid cursor.offset: expected a non-negative integer",
		);
	}
	if (candidate.runs === undefined) return { runId, offset };
	if (!Array.isArray(candidate.runs)) {
		throw new CapnRequestError("Invalid cursor.runs: expected an array");
	}
	if (candidate.runs.length > CAPN_MAX_CURSOR_RUNS) {
		throw new CapnRequestError(
			`Invalid cursor.runs: expected at most ${CAPN_MAX_CURSOR_RUNS} positions`,
		);
	}
	const positions: Array<{ runId: string; offset: number }> = [];
	const seenRunIds = new Set<string>();
	for (const [index, position] of candidate.runs.entries()) {
		if (
			typeof position !== "object" ||
			position === null ||
			Array.isArray(position)
		) {
			throw new CapnRequestError(
				`Invalid cursor.runs[${index}]: expected {runId, offset}`,
			);
		}
		const item = position as { runId?: unknown; offset?: unknown };
		const itemRunId = parseOrThrow(
			NonEmptyStringSchema,
			item.runId,
			`cursor.runs[${index}].runId`,
		);
		const itemOffset = parseOrThrow(
			OffsetSchema,
			item.offset,
			`cursor.runs[${index}].offset`,
		);
		if (itemOffset === undefined) {
			throw new CapnRequestError(
				`Invalid cursor.runs[${index}].offset: expected a non-negative integer`,
			);
		}
		if (!seenRunIds.has(itemRunId)) {
			seenRunIds.add(itemRunId);
			positions.push({ runId: itemRunId, offset: itemOffset });
		}
	}
	const runs = [
		{ runId, offset },
		...positions.filter((position) => position.runId !== runId),
	].slice(0, CAPN_MAX_CURSOR_RUNS);
	return runs.length > 1 ? { runId, offset, runs } : { runId, offset };
}

export function parseOrThrow<T>(
	schema: SafeParser<T>,
	value: unknown,
	label: string,
): T {
	const result = schema.safeParse(value);
	if (!result.success) {
		const detail =
			result.error instanceof Error
				? result.error.message
				: String(result.error);
		throw new CapnRequestError(`Invalid ${label}: ${detail}`);
	}
	return result.data;
}
