/**
 * MCP Eval Router
 *
 * Starts async LLM-powered MCP eval workflows. The workflow instance ID is the
 * run's handle: get_workflow_status reports its state and, once complete, its
 * scored result.
 */

import { implement } from "@orpc/server";
import { mcpEvalContract } from "@tedix/api-contract/contracts/mcp-eval";
import { getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	withFleetAuthority,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { admitEvaluationModel } from "./kernel/llm";

const mcpEvalOs = implement(mcpEvalContract).$context<BaseContext>();
const authed = mcpEvalOs.use(withAuth).use(withFleetAuthority);

export const mcpEvalContractRouter = mcpEvalOs.router({
	run: authed.run
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			const { appSlug, model, customTests } = input;
			const { db, env } = context;
			if (!env.MCP_EVAL_WORKFLOW) {
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"MCP evals are not available in this environment",
				);
			}

			const app = await getAppByUniqueSlug(db, appSlug);
			if (!app)
				throw createError(ErrorCodes.NOT_FOUND, `App "${appSlug}" not found`);
			if (
				!(await admitEvaluationModel(
					env,
					{ organizationId: app.organizationId },
					model,
				))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					model
						? `Eval model ${model} is not available from the app owner's Providers`
						: "The app owner's Providers offer no tool-capable eval model",
				);

			const instance = await env.MCP_EVAL_WORKFLOW.create({
				id: crypto.randomUUID(),
				params: { appSlug, model, customTests },
			});

			return {
				workflowId: instance.id,
				status: "pending" as const,
				message: `MCP eval started for ${appSlug}. Poll with get_workflow_status (workflowId: ${instance.id}); the result is its output once complete.`,
			};
		}),
});
