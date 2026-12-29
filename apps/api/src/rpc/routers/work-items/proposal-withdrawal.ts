import { canWithdrawProposal } from "@tedix/db/queries/work-items/creator-withdrawal";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../../orpc";
import { verifiedActiveUserMembership } from "../work-items-user-membership";

/** Owners and admins cancel with their role; a member may only take back an untouched proposal of their own. */
export async function canWithdrawOwnProposal(
	context: BaseContext,
	item: WorkItem,
	actor: { type: "user"; id: string },
): Promise<boolean> {
	if (item.disposition !== "proposed") return false;
	const { role } = await verifiedActiveUserMembership(context, item.orgId);
	return (
		role === "member" &&
		(await canWithdrawProposal(context.db, item.orgId, item.id, actor))
	);
}
