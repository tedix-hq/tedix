import {
	appendCardRevision,
	CardRevisionSecretError,
} from "@tedix/db/queries/work-items/card-revisions";
import { createError, ErrorCodes } from "../rpc/orpc";

export function rethrowCardRevisionError(error: unknown): never {
	if (error instanceof CardRevisionSecretError)
		throw createError(ErrorCodes.BAD_REQUEST, error.message);
	throw error;
}

export function saveCardRevision(
	...args: Parameters<typeof appendCardRevision>
) {
	return appendCardRevision(...args).catch(rethrowCardRevisionError);
}
