import { call } from "@orpc/server";
import { guestChatResourceId } from "@tedix/api-contract/schemas/os-guest-chat";
import {
	OrganizationRequestSchema,
	type OrganizationRequest,
} from "@tedix/api-contract/schemas/workspace-organization";
import { getLiveChatShareLink } from "@tedix/db/queries/os-share-chats";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { privateWorkspaceContext } from "./private-workspace-context";
import { organizationPurposeContractRouter as purpose } from "./organization-purpose";
import { searchAuditEvents } from "./audit";
import {
	governanceContractRouter,
	redactDecisionRightsForAgents,
} from "./governance";
import { rulesContractRouter } from "./rules";
import { osApprovalRulesContractRouter } from "./os-approval-rules";

export async function readWorkspaceOrganization(
	env: CloudflareEnv,
	input: unknown,
	waitUntil: NonNullable<BaseContext["waitUntil"]>,
) {
	const request = OrganizationRequestSchema.parse(input);
	const { context } = await privateWorkspaceContext(env, request, waitUntil);
	const { read } = request;
	switch (read.action) {
		case "searchMemory":
		case "openMemory": {
			await requireUnsharedChat(context, request);
			const result = await readMemory(context, read);
			// Both the workspace audience and the chat's guest link can change
			// while a read is in flight. Recheck before returning the data.
			await privateWorkspaceContext(env, request, waitUntil);
			await requireUnsharedChat(context, request);
			return result;
		}
		case "getPurpose":
			return call(
				purpose.getActive,
				{},
				{ context, path: ["organizationPurpose", "getActive"] },
			);
		case "listPurposeRevisions":
			return call(
				purpose.listRevisions,
				{ limit: read.limit },
				{ context, path: ["organizationPurpose", "listRevisions"] },
			);
		case "listRules":
			return call(rulesContractRouter.list, read.filters, {
				context,
				path: ["rules", "list"],
			});
		case "listApprovalRules":
			return call(osApprovalRulesContractRouter.list, undefined, {
				context,
				path: ["osApprovalRules", "list"],
			});
		case "getGovernance": {
			const result = await call(governanceContractRouter.overview, undefined, {
				context,
				path: ["governance", "overview"],
			});
			return {
				decisionRights: redactDecisionRightsForAgents(result.decisionRights),
				pendingApprovalsTotal: result.pendingApprovalsTotal,
				tediTotal: result.tediTotal,
			};
		}
		case "searchAudit": {
			const { data, pagination } = await call(searchAuditEvents, read.filters, {
				context,
				path: ["audit", "search"],
			});
			return {
				events: data.map(
					({
						id,
						actorId,
						actorType,
						action,
						resourceType,
						resourceId,
						timestamp,
					}) => ({
						id,
						actorId,
						actorType,
						action,
						resourceType,
						resourceId,
						timestamp,
					}),
				),
				nextCursor: pagination.nextCursor,
			};
		}
	}
}

async function requireUnsharedChat(
	context: BaseContext,
	request: OrganizationRequest,
) {
	if (
		!request.conversationId ||
		(await getLiveChatShareLink(context.db, {
			organizationId: request.organizationId,
			resourceId: guestChatResourceId(
				request.workspaceId,
				request.conversationId,
			),
			now: new Date().toISOString(),
		}))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Organization memory is available only in a chat nobody else can open.",
		);
}

async function readMemory(
	context: BaseContext,
	read: Extract<
		OrganizationRequest["read"],
		{ action: "searchMemory" | "openMemory" }
	>,
) {
	const search = read.action === "searchMemory";
	switch (read.source) {
		case "facts": {
			const { browse } = await import("./memory-graph/observations");
			return call(
				browse,
				{
					view: "observations",
					...(search
						? { search: read.query, limit: read.limit }
						: { factId: read.id, limit: 1 }),
				},
				{ context, path: ["memoryGraph", "browse"] },
			);
		}
		case "entities": {
			const { memoryEntitiesContractRouter: entities } =
				await import("./memory-entities");
			return search
				? call(
						entities.listEntities,
						{ query: read.query, limit: read.limit },
						{
							context,
							path: ["memoryEntities", "listEntities"],
						},
					)
				: call(
						entities.getEntity,
						{ entityId: read.id },
						{
							context,
							path: ["memoryEntities", "getEntity"],
						},
					);
		}
		case "knowledge": {
			const { knowledgeList, knowledgeGet } =
				await import("./cognitive-knowledge");
			if (search)
				return call(
					knowledgeList,
					{
						query: read.query,
						limit: read.limit,
						organizationVisibleOnly: true,
					},
					{ context, path: ["knowledge", "list"] },
				);
			const { entry } = await call(
				knowledgeGet,
				{ id: read.id },
				{
					context,
					path: ["knowledge", "get"],
				},
			);
			return { entry: entry?.visibility === "private" ? null : entry };
		}
	}
}
