import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
} from "@tedix/db/queries/work-items/admissions";
import { WorkItemPurposeError } from "@tedix/db/queries/work-items/purpose";
import {
	createError,
	createErrorWithData,
	createReasonedError,
	ErrorCodes,
} from "../../orpc";

export function rethrowWorkItemPurposeError(error: unknown): void {
	if (!(error instanceof WorkItemPurposeError)) return;
	if (
		error.code === "objective_not_found" ||
		error.code === "objective_wrong_org"
	) {
		throw createError(ErrorCodes.NOT_FOUND, "Objective not found");
	}
	throw createError(ErrorCodes.BAD_REQUEST, error.message);
}

/**
 * Pass `attemptId` for a write fenced to one Attempt. A stale or paused
 * Attempt then answers CONFLICT with `data.retryable: false`, as heartbeats do,
 * so a runner stops instead of repeating the write.
 */
export function rethrowWorkItemWriteError(
	error: unknown,
	options: { attemptId?: string } = {},
): never {
	if (
		error instanceof Error &&
		error.name === "WorkFactoryError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		const code = error.code;
		if (code === "NOT_FOUND") {
			throw createError(ErrorCodes.NOT_FOUND, error.message);
		}
		if (code === "INVALID_INPUT") {
			throw createError(ErrorCodes.BAD_REQUEST, error.message);
		}
		if (
			options.attemptId &&
			(code === "STALE_ATTEMPT" || code === "ATTEMPT_PAUSED")
		) {
			throw createErrorWithData(
				ErrorCodes.CONFLICT,
				code === "STALE_ATTEMPT"
					? `STALE_ATTEMPT: Attempt ${options.attemptId} is no longer current. Stop this run and do not retry. Check the Work Item before requesting a new Attempt.`
					: error.message,
				{ reason: code, attemptId: options.attemptId, retryable: false },
			);
		}
		if (
			code === "STALE_ATTEMPT" ||
			code === "ATTEMPT_PAUSED" ||
			code === "NOT_READY"
		) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		if (code === "ACCEPTANCE_REQUIRED") {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
	}
	throw error;
}

export function rethrowWorkControlError(
	error: unknown,
	options: {
		invalidPrincipal?: "forbidden";
		notFound?: "bad_request";
		transitionConflict?: boolean;
	} = {},
): never {
	if (
		error instanceof Error &&
		error.name === "WorkControlError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		if (error.code === "NOT_FOUND")
			throw createError(
				options.notFound === "bad_request"
					? ErrorCodes.BAD_REQUEST
					: ErrorCodes.NOT_FOUND,
				error.message,
			);
		if (
			error.code === "CONFLICT" ||
			(options.transitionConflict && error.code === "INVALID_TRANSITION")
		) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		if (
			error.code === "INVALID_PRINCIPAL" &&
			options.invalidPrincipal === "forbidden"
		) {
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"invalid_principal",
				error.message,
			);
		}
		if (
			["INVALID_PRINCIPAL", "INVALID_TRANSITION", "NOT_ELIGIBLE"].includes(
				error.code,
			)
		) {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
		throw createError(ErrorCodes.BAD_REQUEST, error.message);
	}
	throw error;
}

/**
 * Every admission-plane rejection is a typed client error. `WorkAdmissionError`
 * is the evaluated verdict and carries its rejection code; a specification that
 * names unregistered pools is unprocessable and carries the missing keys. Any
 * other `WorkControlError` here is a CAS or eligibility conflict. Nothing from
 * this plane may fall through as a 500.
 */
export function rethrowAdmissionError(error: unknown): never {
	if (error instanceof WorkAdmissionSpecificationError) {
		throw baseErrorConstructors.UNPROCESSABLE_CONTENT({
			message: error.message,
			data: { missingResourceKeys: error.missingResourceKeys },
			cause: error,
		});
	}
	if (error instanceof WorkAdmissionError) {
		throw baseErrorConstructors.CONFLICT({
			message: error.message,
			data: {
				rejectionCode: error.rejectionCode,
				reason: error.message.replace(/^NOT_ELIGIBLE: /, ""),
			},
			cause: error,
		});
	}
	if (
		error instanceof Error &&
		error.name === "WorkControlError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		if (error.code === "NOT_FOUND") {
			throw createError(ErrorCodes.NOT_FOUND, error.message);
		}
		if (error.code === "INVALID_PRINCIPAL") {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
		throw createError(ErrorCodes.CONFLICT, error.message);
	}
	const cause =
		error instanceof Error && "cause" in error
			? (error as Error & { cause?: unknown }).cause
			: undefined;
	if (
		(error instanceof Error && /(?:unique|constraint)/i.test(error.message)) ||
		(cause instanceof Error && /(?:unique|constraint)/i.test(cause.message))
	) {
		throw createError(ErrorCodes.CONFLICT, "The resource changed concurrently");
	}
	throw error;
}

/**
 * Attempt writes cross both planes: the admission queries throw
 * `WorkControlError`/`WorkAdmissionError`, the attempt ledger throws
 * `WorkFactoryError`. Map the admission plane first, then the ledger.
 */
export function rethrowAttemptWriteError(error: unknown): never {
	if (
		error instanceof Error &&
		(error.name === "WorkControlError" ||
			error.name === "WorkAdmissionError" ||
			error.name === "WorkAdmissionSpecificationError")
	) {
		rethrowAdmissionError(error);
	}
	rethrowWorkItemWriteError(error);
}
