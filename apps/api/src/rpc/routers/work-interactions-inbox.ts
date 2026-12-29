import { ownerLeadAgentId } from "@tedix/db/queries/work-items/approval-actors";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { markLeadQuestionsRead } from "@tedix/db/queries/work-items/unread-lead-questions";
import { requireOrgId } from "../org-scope";
import { connectionAccessPrompts } from "./work-interaction-connection-copy";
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
		const page = await readInteractionInbox(
			context,
			input,
			caller,
			new Date().toISOString(),
			undefined,
			true,
		);
		if (caller.type === "external_agent")
			await markLeadQuestionsRead(
				context.db,
				requireOrgId(context),
				caller.id,
				page.data.map((row) => row.request.id),
			);
		return page;
	},
);

export const listCliInboxProjectionProcedure =
	readOs.listCliInboxProjection.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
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
			routedForOwner: lead ? caller.id : undefined,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		const prompts = await connectionAccessPrompts(
			context,
			page.data.map((row) => row.request),
		);
		const data = page.data.flatMap((row) =>
			projectCliInboxRow(
				{
					...row,
					request: {
						...row.request,
						prompt: prompts.get(row.request.id) ?? row.request.prompt,
					},
				},
				lead,
			),
		);
		if (caller.type === "external_agent")
			await markLeadQuestionsRead(
				context.db,
				orgId,
				caller.id,
				data.map((row) => row.request.id),
			);
		return {
			data,
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	});
