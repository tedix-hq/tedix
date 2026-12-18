import { ownerLeadAgentId } from "@tedix/db/queries/work-items/delegated-approvals";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { requireOrgId } from "../org-scope";
import {
	projectCliInboxRow,
	readInteractionInbox,
} from "./work-interactions-inbox-projection";
import { readOs } from "./work-interactions-shared";
import { verifiedActiveWorkActor } from "./work-items-principal";

export const listInboxProcedure = readOs.listInbox.handler(
	async ({ input, context }) => {
		const caller = await verifiedActiveWorkActor(
			context,
			requireOrgId(context),
		);
		return readInteractionInbox(
			context,
			input,
			caller,
			new Date().toISOString(),
		);
	},
);

export const listCliInboxProjectionProcedure =
	readOs.listCliInboxProjection.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
		// The owner may answer what routing sent to their lead agent, so their
		// CLI list shows it. The OS deck keeps it off their Needs-you list.
		const lead =
			caller.type === "user"
				? await ownerLeadAgentId(context.db, orgId, caller.id)
				: null;
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			subjectSearch: input.subjectSearch,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			targetType: caller.type,
			targetId: caller.id,
			alsoTarget: lead ? { type: "external_agent", id: lead } : undefined,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		return {
			data: page.data.flatMap(projectCliInboxRow),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	});
