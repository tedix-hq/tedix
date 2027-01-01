import { call } from "@orpc/server";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { AppRuntimeWorkReadSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { listRepositoryPushObservations } from "@tedix/db/queries/repository-push-observations";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { hasRequiredScope } from "../rpc/orpc-authorization";
import { excludedAgentReviewProjectId } from "./agent-review-access";
import { readTedixDeployment } from "./deployed-revisions";
import { readWorkspaceWorkProgress } from "./os-app-work-progress";
import { readRunnerActivity, recordWorkRead } from "./os-app-work-read-helpers";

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
 * checks the binding and the acting principal, then records the same
 * observation receipt a connection read records.
 */
export async function readWorkspaceAppWork(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	input: unknown,
) {
	const args = AppRuntimeWorkReadSchema.parse(input ?? {});
	if (
		resource.providerId !== "tedix" ||
		resource.status !== "active" ||
		resource.organizationId !== context.organizationId
	)
		throw workReadForbidden();

	let actor: { kind: OsCreatedByKind; id: string };
	if (context.authType === "user") {
		if (!context.user?.sub || !context.userRole) throw workReadForbidden();
		actor = { kind: "user", id: context.user.sub };
	} else {
		const { kind, id } = session.principal;
		if (
			(kind !== "external_agent" && kind !== "service" && kind !== "tedi") ||
			!hasRequiredScope(context, "mcp:work.read") ||
			resource.resourceType !== "project" ||
			resource.connectionScope !== "tenant" ||
			("view" in args &&
				![
					"progress",
					"ship",
					"groups",
					"group",
					"groupChanges",
					"dueTasks",
					"milestoneDates",
				].includes(args.view)) ||
			(await excludedAgentReviewProjectId(context, resource.organizationId)) ===
				resource.providerResourceId
		)
			throw workReadForbidden();
		actor = { kind, id };
	}

	const result = await readWorkData(context, session, resource, args);
	await recordWorkRead(context, session, resource, actor, result.receipt);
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
	if ("view" in args && args.view === "deployment") {
		const data = await readTedixDeployment(context.env);
		return {
			data,
			receipt: {
				toolId: "read_tedix_deployment",
				output: Object.fromEntries(
					data.surfaces.map(({ surface, sha }) => [surface, sha]),
				),
			},
		};
	}
	if ("view" in args && args.view === "runners") {
		const data = await readRunnerActivity(context);
		return {
			data,
			receipt: {
				toolId: "read_runner_activity",
				output: {
					lanes: data.lanes.length,
					hours: data.hours.length,
					machinesUnread: data.machinesUnread,
				},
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
	if ("view" in args && args.view === "prepTasks") {
		const { readAppPrepTasks } = await import("./os-app-prep-tasks");
		const page = await readAppPrepTasks(context, resource, args);
		return {
			data: { project: projectSummary, ...page },
			receipt: {
				toolId: args.ids ? "get_work_items" : "list_work_items",
				output: { rows: page.rows.length },
			},
		};
	}
	if ("view" in args && args.view === "milestoneDates") {
		if (
			resource.connectionScope !== "tenant" ||
			(await excludedAgentReviewProjectId(context, resource.organizationId)) ===
				project.id
		)
			throw workReadForbidden();
		const { readAppMilestoneDates } = await import("./os-app-milestone-dates");
		const page = await readAppMilestoneDates(context, project.id, args);
		return {
			data: { project: projectSummary, ...page },
			receipt: {
				toolId: args.ids ? "get_work_items" : "list_work_items",
				output: { rows: page.rows.length },
			},
		};
	}
	if ("view" in args && args.view === "dueTasks") {
		if (
			resource.connectionScope !== "tenant" ||
			(await excludedAgentReviewProjectId(context, resource.organizationId)) ===
				project.id
		)
			throw workReadForbidden();
		const { readAppDueTasks } = await import("./os-app-due-tasks");
		const page = await readAppDueTasks(context, {
			projectId: project.id,
			dueDays: args.dueDays,
			limit: args.limit,
			offset: args.offset,
		});
		return {
			data: { project: projectSummary, ...page },
			receipt: {
				toolId: "list_work_items",
				output: { rows: page.rows.length, total: page.pagination.total },
			},
		};
	}
	if (
		"view" in args &&
		(args.view === "groups" ||
			args.view === "group" ||
			args.view === "groupChanges")
	) {
		if (
			resource.connectionScope !== "tenant" ||
			(await excludedAgentReviewProjectId(context, resource.organizationId)) ===
				project.id
		)
			throw workReadForbidden();
		const { readWorkspaceWorkGroup } = await import("./os-app-work-group");
		const { data, count } = await readWorkspaceWorkGroup(
			context.db,
			resource.organizationId,
			{ ...args, projectId: project.id },
		);
		return {
			data: { project: projectSummary, ...data },
			receipt: {
				toolId: "read_work_group",
				epicId: "epicId" in args ? args.epicId : undefined,
				output: { view: args.view, count },
			},
		};
	}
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
	} else if ("view" in args && args.view === "areaSummary") {
		if (
			session.principal.kind !== "user" ||
			session.principal.id !== context.user?.sub
		)
			throw workReadForbidden();
		const { readWorkspaceAreaSummary } = await import("./os-app-area-summary");
		const summary = await readWorkspaceAreaSummary(context, project.id);
		result = { project: projectSummary, ...summary };
		receipt = {
			toolId: "read_work_area_summary",
			output: { ...summary.counts, decisions: summary.decisions.length },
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
			await import("../rpc/routers/work-items/work-cli-projections");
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
