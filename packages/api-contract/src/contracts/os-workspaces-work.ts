import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	OsWorkspaceProjectSchema,
	OsWorkspaceProjectStatusSchema,
	OsWorkspaceWorkOfferProjectsSchema,
} from "../schemas/os-workspaces";
import {
	listLimitSchema,
	workspaceIdInput,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

export const workContract = oc.router({
	listOfferProjects: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/work/offer-projects",
			summary: "List linked projects where the person can accept a Work offer",
			mcp: {
				tool: "list_workspace_work_offer_projects",
				renameFrom: "work_list_offer_projects",
				scope: "mcp:apps.read",
			},
		})
		.input(workspaceIdInput.extend({ forRun: z.boolean().optional() }).strict())
		.output(OsWorkspaceWorkOfferProjectsSchema),
	listProjects: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/work/projects",
			summary: "List canonical Work projects linked to a Workspace",
			description:
				"Defines the native Work view scope without copying Work Items, dependencies, or status into the Workspace domain.",
			mcp: {
				tool: "list_workspace_work_projects",
				renameFrom: "work_list_projects",
				scope: "mcp:apps.read",
			},
		})
		.input(
			workspaceIdInput
				.extend({
					status: OsWorkspaceProjectStatusSchema.optional().describe(
						"Lifecycle filter; omitted returns active and removed project links",
					),
					limit: listLimitSchema,
				})
				.strict(),
		)
		.output(
			z.object({
				items: z.array(OsWorkspaceProjectSchema),
				truncated: z.boolean(),
			}),
		),
	attachProject: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/work/projects",
			summary: "Link a canonical Work project to a Workspace",
			mcp: {
				tool: "attach_workspace_work_project",
				renameFrom: "work_attach_project",
				endpointScope: true,
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceIdInput.extend({ projectId: z.string().uuid() }))
		.output(z.object({ link: OsWorkspaceProjectSchema })),
	removeProject: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/work/projects/{projectId}/remove",
			summary: "Remove a Work project from a Workspace view",
			mcp: {
				hidden: true,
				retired: true,
				tool: "remove_workspace_work_project",
				renameFrom: "work_remove_project",
				scope: "mcp:apps.admin",
			},
		})
		.input(
			workspaceIdInput.extend({
				projectId: z.string().uuid(),
				expectedUpdatedAt: z.string(),
			}),
		)
		.output(z.object({ link: OsWorkspaceProjectSchema })),
});
