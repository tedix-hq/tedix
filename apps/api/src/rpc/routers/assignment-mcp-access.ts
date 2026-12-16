import { implement } from "@orpc/server";
import { tediAppAssignmentsContract } from "@tedix/api-contract/contracts/tedi-app-assignments";
import { getAssignedAppRoles } from "@tedix/auth/fga";
import { getAppById } from "@tedix/db/queries/app-records";
import { getAppBySlug, getAppsByOrganization } from "@tedix/db/queries/apps";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { validateTediAihClientForApp } from "../../lib/tedi-aih-client-sync";
import {
	runTediMcpAccessBatchOnTargets,
	toTediMcpAccessHealth,
} from "../../services/tedi-mcp-access";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import {
	getMgmtClient,
	requireAihManagementEnv,
	requireSecretsMasterKey,
} from "./assignment-aih-sync";

const assignmentsOs = implement(
	tediAppAssignmentsContract,
).$context<BaseContext>();
const authedOs = assignmentsOs.use(withAuth);

async function loadMcpAccessBatchApps(
	context: BaseContext,
	orgId: string,
	input: { appId?: string; appSlug?: string },
) {
	if (input.appId || input.appSlug) {
		const app = input.appId
			? await getAppById(context.db, input.appId)
			: await getAppBySlug(context.db, input.appSlug!.trim());
		if (!app || app.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}
		if (input.appSlug && app.slug !== input.appSlug.trim().toLowerCase()) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"appId and appSlug refer to different apps",
			);
		}
		return [app];
	}

	return getAppsByOrganization(context.db, orgId);
}

async function loadMcpAccessBatchTedis(
	context: BaseContext,
	orgId: string,
	input: { tediId?: string },
) {
	if (input.tediId) {
		const tedi = await getTediById(context.db, input.tediId);
		if (!tedi || tedi.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		}
		return [tedi];
	}

	return getTedisByOrganization(context.db, orgId);
}

async function runMcpAccessBatch(params: {
	context: BaseContext;
	orgId: string;
	input: {
		tediId?: string;
		appId?: string;
		appSlug?: string;
		includeValid?: boolean;
		includeSkipped?: boolean;
		includeNonAih?: boolean;
		dryRun?: boolean;
	};
	repairInvalid: boolean;
}) {
	const { context, orgId, input, repairInvalid } = params;
	const apps = await loadMcpAccessBatchApps(context, orgId, input);
	const tedis = await loadMcpAccessBatchTedis(context, orgId, input);
	return runTediMcpAccessBatchOnTargets({
		db: context.db,
		env: context.env,
		orgId,
		input,
		apps,
		tedis,
		repairInvalid,
		createdBy: context.user?.sub ?? null,
	});
}

/**
 * Validate a tedi's MCP access to an assigned app without mutating Descope or D1.
 */
export const validateMcpAccessProcedure = authedOs.validateMcpAccess
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		if (!input.appId && !input.appSlug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Either appId or appSlug is required",
			);
		}

		const app = input.appId
			? await getAppById(context.db, input.appId)
			: await getAppBySlug(context.db, input.appSlug!.trim());
		if (!app || app.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}

		if (input.appSlug && app.slug !== input.appSlug.trim().toLowerCase()) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"appId and appSlug refer to different apps",
			);
		}

		const tedi = await getTediById(context.db, input.tediId);
		if (!tedi || tedi.organizationId !== orgId || !tedi.descopeUserId) {
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		}

		const mgmt = getMgmtClient(context);
		const assignedRoles = await getAssignedAppRoles(mgmt, tedi.descopeUserId, [
			app.id,
		]);
		const role = assignedRoles[app.id];
		if (!role) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Tedi is not assigned to this app",
			);
		}

		return validateTediAihClientForApp({
			env: requireAihManagementEnv(context),
			db: context.db,
			masterKey: requireSecretsMasterKey(context),
			tedi,
			app,
			role,
		});
	});

/**
 * Validate all matching tedi MCP app assignments without mutation.
 */
export const validateMcpAccessBatchProcedure = authedOs.validateMcpAccessBatch
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		return runMcpAccessBatch({
			context,
			orgId,
			input,
			repairInvalid: false,
		});
	});

/**
 * Validate all matching tedi MCP app assignments and repair invalid rows.
 */
export const repairMcpAccessBatchProcedure = authedOs.repairMcpAccessBatch
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		return runMcpAccessBatch({
			context,
			orgId,
			input,
			repairInvalid: true,
		});
	});

/**
 * Compact fleet health summary for tedi MCP app access.
 */
export const mcpAccessHealthProcedure = authedOs.mcpAccessHealth
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const result = await runMcpAccessBatch({
			context,
			orgId,
			input: {
				...input,
				includeValid: false,
				includeSkipped: input.includeSkipped ?? false,
			},
			repairInvalid: false,
		});
		return toTediMcpAccessHealth(result);
	});

/**
 * Start durable tedi MCP access-health workflow for this organization.
 */
export const runMcpAccessHealthWorkflowProcedure =
	authedOs.runMcpAccessHealthWorkflow
		.use(AUTHZ.tedisWrite)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const orgId = context.organizationId;
			const workflow = context.env.TEDI_MCP_ACCESS_HEALTH_WORKFLOW;
			if (!workflow) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"TEDI_MCP_ACCESS_HEALTH_WORKFLOW not configured",
				);
			}
			const repairInvalid = input.repairInvalid ?? false;
			const dryRun = input.dryRun ?? !repairInvalid;
			const instance = await workflow.create({
				params: {
					...input,
					organizationIds: [orgId],
					repairInvalid,
					dryRun,
					source: "operator",
				},
			});
			return {
				workflowId: instance.id,
				status: "queued" as const,
				repairInvalid,
				dryRun,
			};
		});
