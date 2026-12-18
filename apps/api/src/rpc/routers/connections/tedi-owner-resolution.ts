import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { type BaseContext, createUnavailableError } from "../../orpc";

/**
 * The tedi owner adds the owner-personal credential step. A failed lookup is
 * an outage, not "no owner": skipping the step would report "connect required"
 * or hide the owner's connections.
 */
export async function resolveTediOwnerUserId(
	context: BaseContext,
	tediId: string,
	organizationId: string,
): Promise<string | null> {
	try {
		const tedi = await getTediByIdForOrganization(
			context.db,
			tediId,
			organizationId,
		);
		return tedi?.ownerUserId ?? null;
	} catch (error) {
		console.error("[Connections] Tedi owner lookup failed", {
			tediId,
			exception: safeExceptionTopology(error),
		});
		throw createUnavailableError(
			"tedi_owner_lookup_unavailable",
			"Could not load the tedi owner to resolve its credentials. Try again.",
		);
	}
}
