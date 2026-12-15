import { auditActor } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function publishedBy(context: BaseContext): string {
	return auditActor(context).actorId;
}

export function unwrapRevision<T>(
	result: { ok: true; revision: T } | { ok: false; reason: string },
	notFoundMessage: string,
): T {
	if (result.ok) return result.revision;
	if (result.reason === "not_found") {
		throw createError(ErrorCodes.NOT_FOUND, notFoundMessage);
	}
	if (result.reason === "family_mismatch") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Revisions do not belong to the same definition family",
		);
	}
	throw createError(
		ErrorCodes.CONFLICT,
		"The definition head or tedi pin changed concurrently",
	);
}
