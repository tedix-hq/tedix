import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { withServiceAuth } from "../../orpc-forwarded-identity";
import { REPO_COMMIT_WRITE_KIND } from "@tedix/api-contract/schemas/repo-commit-write";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { authed, kernelRuntimeOs } from "./policy-normalization";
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
		const instance = await context.env.KERNEL_GOAL_LOOP_WORKFLOW.create({
			params: {
				organizationId,
				content: input.content,
				condition: input.condition,
				maxTurns: input.maxTurns,
				budgetUsd: input.budgetUsd,
				evaluator: input.evaluator,
				objectiveId: input.objectiveId,
				conversationId: input.conversationId,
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

export const getRepoCommitApprovalStatusRoute =
	kernelRuntimeOs.getRepoCommitApprovalStatus
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			const row = await getApprovalRequestById(
				context.db,
				input.approvalRequestId,
			);
			if (
				!row ||
				row.tediId !== input.tediId ||
				(row.payload as Record<string, unknown> | null)?.kind !==
					REPO_COMMIT_WRITE_KIND
			) {
				throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
			}
			return {
				status: row.status,
				resolution: row.resolution,
			};
		});
