import { implement } from "@orpc/server";
import {
	type WorkflowStatus,
	workflowsContract,
} from "@tedix/api-contract/contracts/workflows";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getRecentWorkflowRunRecords } from "@tedix/db/queries/workflow-runs";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { listWorkflowDefinitionHealth } from "./workflow-definition-health";
import {
	listWorkflowDefinitions,
	workflowStatusBindings,
} from "./workflow-definitions";

const workflowsOs = implement(workflowsContract).$context<BaseContext>();

/**
 * Create authenticated implementer - ALL procedures inherit auth
 * This ensures all workflows endpoints require authentication
 */
const authedWorkflowsOs = workflowsOs.use(withAuth);

/**
 * Map Cloudflare Workflow status to our simplified status
 */
function mapWorkflowStatus(status: string): WorkflowStatus {
	const statusMap: Record<string, WorkflowStatus> = {
		running: "processing",
		complete: "completed",
		errored: "failed",
		terminated: "failed",
		queued: "queued",
		waiting: "waiting",
		waitingForSleep: "waiting",
	};
	return statusMap[status] || "processing";
}

/**
 * Core logic for getting workflow status across platform Workflow bindings.
 */
async function handleGetStatus(workflowId: string, context: BaseContext) {
	const { env } = context;

	for (const candidate of workflowStatusBindings(env)) {
		if (!candidate.binding) continue;
		try {
			const instance = await candidate.binding.get(workflowId);
			const status = await instance.status();
			return {
				id: workflowId,
				status: mapWorkflowStatus(status.status),
				workflowType: candidate.type,
				output: status.status === "complete" ? status.output : null,
			};
		} catch {}
	}

	throw createError(
		ErrorCodes.NOT_FOUND,
		`Workflow ${workflowId} not found in any platform workflow binding`,
	);
}

/** Platform workflow status and run records are platform data, not an org's. */
function requirePlatformOperator(context: BaseContext): void {
	if (!isPlatformPrincipal(context))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Platform workflow status and runs are available to platform operators only",
		);
}

export const getStatusContract = authedWorkflowsOs.getStatus
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		requirePlatformOperator(context);
		const { workflowId } = input;
		const workflow = await handleGetStatus(workflowId, context);

		return {
			data: workflow,
		};
	});

export const listDefinitionsContract = authedWorkflowsOs.listDefinitions
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) =>
		listWorkflowDefinitions(input, context),
	);

export const listDefinitionHealthContract =
	authedWorkflowsOs.listDefinitionHealth
		.use(AUTHZ.tedisRead)
		.handler(async ({ input, context }) =>
			listWorkflowDefinitionHealth(input, context),
		);

export const listRunsContract = authedWorkflowsOs.listRuns
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		requirePlatformOperator(context);
		const runs = await getRecentWorkflowRunRecords(context.db, {
			workflowType: input.workflowType,
			limit: input.limit,
		});

		return {
			runs: runs.map((run) => ({
				id: run.id,
				workflowType: run.workflowType,
				workflowId: run.workflowId,
				trigger: run.trigger,
				target: run.target ?? null,
				status: run.status,
				startedAt: run.startedAt,
				completedAt: run.completedAt ?? null,
				totalCount: run.totalCount ?? null,
				successCount: run.successCount ?? null,
				errorCount: run.errorCount ?? null,
				output: run.output ?? null,
				error: run.error ?? null,
			})),
		};
	});

/**
 * Contract-based router using os.router() pattern
 * This enforces that all procedures match the contract
 */
export const workflowsContractRouter = authedWorkflowsOs.router({
	getStatus: getStatusContract,
	listDefinitions: listDefinitionsContract,
	listDefinitionHealth: listDefinitionHealthContract,
	listRuns: listRunsContract,
});
