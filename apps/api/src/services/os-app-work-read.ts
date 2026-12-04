import { call } from "@orpc/server";
import { AppRuntimeWorkReadSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects";
import { listRepositoryPushObservations } from "@tedix/db/queries/repository-observer";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";

import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { readWorkspaceWorkProgress } from "./os-app-work-progress";

const SHIP_LOOKBACK_MS = 7 * 86_400_000;

function workReadForbidden() {
	return createError(
		ErrorCodes.FORBIDDEN,
		"Work read is not permitted for this slot",
	);
}

/**
 * Read the Work data bound to a granted slot. The
 * app router has already checked the session, role and slot grant; this
 * checks the binding and the acting member, then records the same
 * observation receipt a connection read records.
 */
export async function readWorkspaceAppWork(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	input: unknown,
) {
	const args = AppRuntimeWorkReadSchema.parse(input ?? {});
	const actingUserId = context.user?.sub;
	if (
		!actingUserId ||
		resource.providerId !== "tedix" ||
		resource.status !== "active" ||
		resource.organizationId !== context.organizationId ||
		context.authType !== "user" ||
		!context.userRole
	)
		throw workReadForbidden();

	const result = await readWorkData(context, session, resource, args);
	await recordWorkRead(
		context,
		session,
		resource,
		actingUserId,
		result.receipt,
	);
	return JsonValueSchema.parse(result.data);
}

async function readWorkData(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	args: ReturnType<typeof AppRuntimeWorkReadSchema.parse>,
) {
	if ("view" in args && args.view === "attemptOutcomes") {
		if (
			resource.resourceType !== "organization" ||
			resource.connectionScope !== "tenant" ||
			resource.providerResourceId !== resource.organizationId ||
			session.principal.kind !== "user" ||
			session.principal.id !== context.user?.sub ||
			(context.userRole !== "owner" && context.userRole !== "admin")
		)
			throw workReadForbidden();
		const { getAttemptOutcomeSummaryProcedure } =
			await import("../rpc/routers/work-items/factory-projections");
		const data = await call(
			getAttemptOutcomeSummaryProcedure,
			{ limit: 1000 },
			{ context },
		);
		return {
			data,
			receipt: {
				toolId: "read_work_attempt_outcomes",
				output: { rows: data.rows.length },
			},
		};
	}
	if (
		resource.resourceType !== "project" ||
		(args.projectId !== undefined &&
			args.projectId !== resource.providerResourceId)
	)
		throw workReadForbidden();
	const project = await getProjectByIdForOrganization(
		context.db,
		resource.organizationId,
		resource.providerResourceId,
	);
	if (!project) throw workReadForbidden();
	const projectSummary = { id: project.id, name: project.name };
	let result;
	let receipt;
	if ("view" in args && args.view === "ship") {
		const readAt = new Date().toISOString();
		const pushes = await listRepositoryPushObservations(context.db, {
			orgId: resource.organizationId,
			projectId: project.id,
			since: new Date(Date.now() - SHIP_LOOKBACK_MS).toISOString(),
			limit: args.limit,
		});
		result = {
			project: projectSummary,
			readAt,
			pushes: pushes.map(
				({ id, createdAt, sha, evidenceUrl, shipResults }) => ({
					workItemId: id,
					pushedAt: createdAt,
					sha,
					evidenceUrl,
					shipResults,
				}),
			),
		};
		receipt = {
			toolId: "list_repository_ship_results",
			epicId: undefined,
			output: { pushes: pushes.length },
		};
	} else if ("view" in args) {
		const progress = await readWorkspaceWorkProgress(
			context,
			project.id,
			args.epicId,
		);
		result = { project: projectSummary, ...progress };
		receipt = {
			toolId: "read_work_progress",
			epicId: args.epicId,
			output: progress.counts,
		};
	} else {
		const { listCliProjectionProcedure } =
			await import("../rpc/routers/work-items/creation-reads");
		const page = await call(
			listCliProjectionProcedure,
			{
				view: "board",
				projectId: project.id,
				limit: args.limit,
				offset: args.offset,
			},
			{ context },
		);
		result = {
			project: projectSummary,
			rows: page.data,
			pagination: page.pagination,
		};
		receipt = {
			toolId: "list_work_item_cli_rows",
			epicId: undefined,
			output: { rows: page.data.length, total: page.pagination.total },
		};
	}
	return { data: result, receipt };
}

async function recordWorkRead(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	actingUserId: string,
	receipt: { toolId: string; epicId?: string; output: unknown },
) {
	await createOsGadgetExecution(coreQueryDb(context.env), {
		id: crypto.randomUUID(),
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		gadgetId: session.gadgetId,
		revisionId: session.revisionId,
		revision: session.revision,
		status: "completed",
		completedAt: new Date().toISOString(),
		input: JSON.stringify({
			kind: "connection_observation",
			appSlug: "tedix-work",
			toolId: receipt.toolId,
			epicId: receipt.epicId,
			slot: resource.slot,
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: resource.providerResourceId,
			resourceName: resource.name,
			account: "organization",
			actingUserId,
			checkEachPersonsAccess: true,
			ownAccess: "own_account",
			mode: "enforce",
			wouldDeny: false,
			containsRestrictedData: false,
		}),
		output: JSON.stringify(receipt.output),
		grantedCapabilities: JSON.stringify(["work.read"]),
		policyDecision: JSON.stringify({
			allowed: true,
			reasons: ["connection_observation", "own_access:own_account"],
		}),
		createdByKind: "user",
		createdById: actingUserId,
		runtimeEnvironment: context.env.ENVIRONMENT,
	});
}
