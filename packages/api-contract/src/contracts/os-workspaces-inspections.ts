import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	OsInspectableWorkspaceSchema,
	OsWorkspaceInspectionRecordSchema,
	OsWorkspaceInspectionStartInputSchema,
	OsWorkspaceInspectionStartSchema,
} from "../schemas/os-workspace-inspections";

export const inspectionsContract = oc.router({
	workspaces: oc
		.route({
			method: "GET",
			path: "/inspections/workspaces",
			summary: "List the workspaces an organization admin can inspect",
			description:
				"Every active workspace of the organization, private ones included, for its active owners and admins. Lists names only; reading one needs a recorded inspection.",
			// Workspace inspection is for a signed-in owner or admin in Tedix OS; the handlers refuse every agent and machine caller.
			mcp: { hidden: true },
		})
		.input(z.object({}).strict())
		.output(z.object({ items: z.array(OsInspectableWorkspaceSchema) })),
	start: oc
		.route({
			method: "POST",
			path: "/inspections",
			summary: "Start a read-only inspection of a workspace",
			description:
				"An active owner or admin records an inspection of a workspace, with an optional reason. For the next hour they can read its files, app list, chat history and activity, and change nothing. The record is shown to the workspace's members and in the organization audit log.",
			// Workspace inspection is for a signed-in owner or admin in Tedix OS; the handlers refuse every agent and machine caller.
			mcp: { hidden: true },
		})
		.input(OsWorkspaceInspectionStartInputSchema)
		.output(OsWorkspaceInspectionStartSchema),
	history: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/inspections",
			summary: "List the inspections of a workspace",
			description:
				"Who among the organization's admins inspected this workspace, and when, newest first.",
			// Workspace inspection is for a signed-in owner or admin in Tedix OS; the handlers refuse every agent and machine caller.
			mcp: { hidden: true },
		})
		.input(z.object({ workspaceId: z.string().uuid() }).strict())
		.output(z.object({ items: z.array(OsWorkspaceInspectionRecordSchema) })),
});
