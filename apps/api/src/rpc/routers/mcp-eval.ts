import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { findCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
/**
 * MCP Eval Router
 *
 * Starts async LLM-powered MCP eval workflows. The workflow instance ID is the
 * run's handle: get_workflow_status reports its state and, once complete, its
 * scored result.
 */

import { implement } from "@orpc/server";
import { mcpEvalContract } from "@tedix/api-contract/contracts/mcp-eval";
import { getAppBySlug } from "@tedix/db/queries/apps";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	withFleetAuthority,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

const mcpEvalOs = implement(mcpEvalContract).$context<BaseContext>();
const authed = mcpEvalOs.use(withAuth).use(withFleetAuthority);

export const mcpEvalContractRouter = mcpEvalOs.router({
	run: authed.run
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			const { appSlug, model, customTests } = input;
			const { db, env } = context;
			const catalog = await getPublishedModelCatalog(db);
			if (!findCatalogEntry(model, catalog.entries))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Eval model is not configured",
				);

			if (!env.MCP_EVAL_WORKFLOW) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"MCP_EVAL_WORKFLOW not configured",
				);
			}

			if (!(await getAppBySlug(db, appSlug)))
				throw createError(ErrorCodes.NOT_FOUND, `App "${appSlug}" not found`);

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
