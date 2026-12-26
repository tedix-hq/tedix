import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { workspaceIdInput } from "../schemas/os-workspace-procedure-schemas";
import { OsWorkspacePreferenceSchema } from "../schemas/os-workspaces";

export const workspacePreferencesContract = oc.router({
	list: oc
		.route({
			method: "GET",
			path: "/workspace-preferences",
			summary: "List personal Tedix OS workspace preferences",
			description:
				"Returns presentation-only favorite and recency metadata for the current user. Workspace ownership and lifecycle remain authoritative in os_workspaces.",
		})
		.route({
			mcp: {
				tool: "list_os_workspace_preferences",
				renameFrom: "workspace_preferences_list",
				scope: "mcp:apps.read",
			},
		})
		.input(z.strictObject({}))
		.output(z.object({ items: z.array(OsWorkspacePreferenceSchema) })),
	setFavorite: oc
		.route({
			method: "PUT",
			path: "/workspaces/{workspaceId}/favorite",
			summary: "Set a personal workspace favorite",
		})
		.route({
			mcp: {
				tool: "set_os_workspace_favorite",
				renameFrom: "workspace_preferences_set_favorite",
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceIdInput.extend({ favorite: z.boolean() }))
		.output(z.object({ preference: OsWorkspacePreferenceSchema })),
	touch: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/touch",
			summary: "Record a personal workspace visit",
		})
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "touch_os_workspace",
				renameFrom: "workspace_preferences_touch",
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceIdInput)
		.output(z.object({ preference: OsWorkspacePreferenceSchema })),
});
