import { call } from "@orpc/server";
import type { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-interactions";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../orpc";

/** Create before answering so a failed create leaves the proposal answerable. */
export async function materializeWorkProposal(
	context: BaseContext,
	orgId: string,
	proposal: ReturnType<typeof WorkProposalMetadataSchema.parse>["proposal"],
) {
	const { createProcedure } = await import("./work-items/work-item-create");
	async function create(item: typeof proposal.item, parentWorkItemId?: string) {
		const lookup = () =>
			getWorkItemBySourceIntentId(context.db, {
				orgId,
				sourceIntentId: item.sourceIntentId,
			});
		const existing = await lookup();
		if (existing) return existing.id;
		try {
			const created = await call(
				createProcedure,
				{
					...item,
					workKind: "other",
					priority: "normal",
					projectId: proposal.projectId,
					parentWorkItemId,
					// Unfiled roots need a bounded purpose; children inherit theirs.
					workClass: parentWorkItemId ? undefined : "maintenance",
				},
				{ context },
			);
			return created.id;
		} catch (error) {
			// The unique source-intent index also arbitrates concurrent accepts.
			const winner = await lookup();
			if (winner) return winner.id;
			throw error;
		}
	}
	const itemId = await create(proposal.item, proposal.parentWorkItemId);
	const ids = [itemId];
	for (const child of proposal.children) ids.push(await create(child, itemId));
	return ids;
}
