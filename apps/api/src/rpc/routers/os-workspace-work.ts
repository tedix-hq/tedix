import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import {
	type OsWorkspaceProject,
	OsWorkspaceProjectSchema,
} from "@tedix/api-contract/schemas/os-workspaces";
import { canOperateProjectWork } from "@tedix/api-contract/schemas/work-specification-policy";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import {
	getOsWorkspaceProject,
	listOsWorkspaceLinkedWorkProjects,
	listOsWorkspaceProjects,
	removeOsWorkspaceProject,
} from "@tedix/db/queries/os-workspaces/projects";
import {
	getOsWorkspaceSummary,
	parseOsWorkspaceSummaryPayload,
} from "@tedix/db/queries/os-workspaces/summaries";
import {
	getProjectByIdForOrganization,
	listActiveProjectsForOrganization,
} from "@tedix/db/queries/projects/crud";

import type { OsWorkspaceProjectRow } from "@tedix/db/schema/os-workspaces";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { scheduleOsWorkspaceSummaryPublish } from "../../services/workspace-summaries";
import { ensureWorkspaceProjectLink } from "./os-workspaces-shared";
import { requireWorkspace } from "./workspace-guards";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readWork = authed.use(AUTHZ.osRead).use(AUTHZ.objectiveRead);
const authorWork = authed.use(AUTHZ.osAuthor).use(AUTHZ.objectiveWrite);

const mapLink = (row: OsWorkspaceProjectRow): OsWorkspaceProject =>
	OsWorkspaceProjectSchema.parse(row);

const listOfferProjects = authed
	.use(AUTHZ.osRead)
	.work.listOfferProjects.handler(async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const userId = context.authType === "user" ? context.user?.sub : undefined;
		if (!userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A person must accept the Work offer",
			);
		const db = coreQueryDb(context.env);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const [links, member, role] = await Promise.all([
			listOsWorkspaceLinkedWorkProjects(db, scope),
			getMemberAccessByUserId(db, workspace.organizationId, userId),
			readWorkspaceRuntimeRole(db, scope, {
				actorId: userId,
				actorKind: "user",
			}),
		]);
		let projects = links;
		if (
			input.forRun &&
			workspace.visibility === "private" &&
			workspace.ownerUserId === userId &&
			operationAllowed(role, "app.chat")
		) {
			const { edges, links: shares } = await loadOsWorkspacePermissionRows(db, {
				...scope,
				collaborators: false,
			});
			if (workspaceOnlyOpenableBy({ userId, workspace, edges, links: shares }))
				projects = await listActiveProjectsForOrganization(
					db,
					scope.organizationId,
				);
		}
		return {
			hasLinkedProjects: links.length > 0,
			items: operationAllowed(role, "app.chat")
				? projects
						.filter((project) =>
							canOperateProjectWork(member, project, "acceptance"),
						)
						.map(({ id, name }) => ({ id, name }))
				: [],
		};
	});

const listProjects = readWork.work.listProjects.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const db = coreQueryDb(context.env);
		// The Work board reads the workspace's published summary row for active
		// links; it lags the link write by the queue lag (bounded seconds).
		// Anything the summary does not model — no row yet, or a `removed`
		// listing — reads the source table, and a miss queues the first
		// snapshot so the next read lands on the summary path.
		const summary = await getOsWorkspaceSummary(db, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		});
		if (summary && (!input.status || input.status === "active")) {
			const links = parseOsWorkspaceSummaryPayload(summary).workLinks;
			return {
				items: links.slice(0, input.limit).map(mapLink),
				truncated: links.length > input.limit,
			};
		}
		if (!summary) {
			scheduleOsWorkspaceSummaryPublish(context, {
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
			});
		}
		const rows = await listOsWorkspaceProjects(db, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			status: input.status,
			limit: input.limit + 1,
		});
		return {
			items: rows.slice(0, input.limit).map(mapLink),
			truncated: rows.length > input.limit,
		};
	},
);

const attachProject = authorWork.work.attachProject.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const project = await getProjectByIdForOrganization(
			context.db,
			workspace.organizationId,
			input.projectId,
		);
		if (!project) {
			throw createError(ErrorCodes.NOT_FOUND, "Work project not found");
		}
		const { link } = await ensureWorkspaceProjectLink(context, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			projectId: project.id,
		});
		scheduleOsWorkspaceSummaryPublish(context, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		});
		return { link: mapLink(link) };
	},
);

const removeProject = authorWork.work.removeProject.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const db = coreQueryDb(context.env);
		const current = await getOsWorkspaceProject(db, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			projectId: input.projectId,
		});
		if (!current)
			throw createError(ErrorCodes.NOT_FOUND, "Work project link not found");
		if (current.status === "removed") return { link: mapLink(current) };
		const removed = await removeOsWorkspaceProject(db, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			projectId: input.projectId,
			expectedUpdatedAt: input.expectedUpdatedAt,
			now: new Date().toISOString(),
		});
		if (!removed) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Work project link changed; reload",
			);
		}
		scheduleOsWorkspaceSummaryPublish(context, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		});
		return { link: mapLink(removed) };
	},
);

export const osWorkspaceWorkProcedures = {
	listOfferProjects,
	listProjects,
	attachProject,
	removeProject,
};
