import { getScheduleCoverPerson } from "@tedix/db/queries/skill-schedules/cover";
import { resolveRecipient } from "@tedix/db/queries/skill-stop-notice";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { BaseContext } from "../rpc/orpc";

/** Who a failure notice goes to while nobody covers the schedule. */
export async function usualFailureRecipient(
	context: BaseContext,
	organizationId: string,
	tediId: string,
) {
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		organizationId,
	);
	const userId = await resolveRecipient(
		context.db,
		organizationId,
		tedi?.ownerUserId ?? null,
	);
	return userId
		? getScheduleCoverPerson(context.db, organizationId, userId)
		: null;
}
