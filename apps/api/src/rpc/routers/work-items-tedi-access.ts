import { getTediById } from "@tedix/db/queries/tedi-reads";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";

export async function assertTediAccess(
	context: BaseContext,
	tediId: string,
	orgId: string,
) {
	const tedi = await getTediById(context.db, tediId);
	if (!tedi) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
	if (tedi.organizationId !== orgId) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"tedi_access_denied",
			"Access denied to this tedi",
		);
	}
	if (tedi.retiredAt !== null) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"tedi_retired",
			"Retired tedis cannot mutate Work",
		);
	}
	return tedi;
}
