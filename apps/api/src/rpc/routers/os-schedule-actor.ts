import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { BaseContext } from "../orpc";

export type ScheduleActor = { userId: string; memberId: string | null };

export async function signedInActor(
	context: BaseContext,
	organizationId: string,
): Promise<ScheduleActor | null> {
	const userId =
		context.authType === "user" &&
		!context.tediId &&
		!context.browserAgentSeat &&
		!context.externalAgentPrincipalId
			? context.user?.sub
			: undefined;
	if (!userId) return null;
	const member = await getMemberAccessByUserId(
		coreQueryDb(context.env),
		organizationId,
		userId,
	);
	return {
		userId,
		memberId: member?.status === "active" ? member.userId : null,
	};
}

export function ownsTedi(actor: ScheduleActor | null, tedi: Tedi) {
	return Boolean(
		actor &&
		(tedi.ownerUserId === actor.userId ||
			tedi.descopeUserId === actor.userId ||
			(actor.memberId && tedi.ownerUserId === actor.memberId)),
	);
}
