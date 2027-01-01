import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import { chatPersonOf } from "../../../services/asked-chat";
import { privateChatWorkspaceId } from "../../../services/person-chat";
import { chatWorkspaceId } from "../kernel/conversation-ids";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { withServiceAuth } from "../../service-auth";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { authed, kernelRuntimeOs } from "./procedures";
import {
	proposeCodemodeExecuteImpl,
	proposeRepoCommitImpl,
} from "./codemode-repo-proposals";

export const startGoalLoopRoute = authed.startGoalLoop
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		if (input.evaluator === "work_items" && !input.objectiveId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"objectiveId is required when evaluator is 'work_items'",
			);
		}
		if (input.conversationId && chatWorkspaceId(input.conversationId))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Write /goal in that chat to start a goal there",
			);
		const older =
			input.conversationId &&
			(await getKernelConversation(context.db, {
				organizationId,
				conversationId: input.conversationId,
			}));
		// Only an older Home chat is continued; any other goal a person starts
		// runs in a new chat they can follow.
		const conversationId =
			older && !older.deletedAt ? input.conversationId : undefined;
		const starter =
			conversationId || organizationId !== context.organizationId
				? null
				: chatPersonOf(context);
		const person = starter
			? {
					userId: starter.personId,
					workspaceId: await privateChatWorkspaceId(context, {
						organizationId,
						personId: starter.personId,
					}),
					// A coding agent's goal keeps the agent's own rights.
					...(starter.agentId ? { agentId: starter.agentId } : {}),
				}
			: undefined;
		const instance = await context.env.KERNEL_GOAL_LOOP_WORKFLOW.create({
			params: {
				organizationId,
				content: input.content,
				condition: input.condition,
				maxTurns: input.maxTurns,
				budgetUsd: input.budgetUsd,
				evaluator: input.evaluator,
				objectiveId: input.objectiveId,
				conversationId,
				person,
			},
		});
		return {
			workflowId: instance.id,
		};
	});

export const proposeRepoCommitRoute = kernelRuntimeOs.proposeRepoCommit
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		return proposeRepoCommitImpl(context, input);
	});

export const proposeCodemodeExecuteRoute =
	kernelRuntimeOs.proposeCodemodeExecute
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			return proposeCodemodeExecuteImpl(context, input);
		});
