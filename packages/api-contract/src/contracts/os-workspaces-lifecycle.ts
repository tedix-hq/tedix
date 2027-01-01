import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { AcknowledgeDependentsSchema } from "../schemas/common";
import { workspaceIdInput } from "../schemas/os-workspace-procedure-schemas";
import {
	OsArchivedPurgeInputSchema,
	OsArchivedPurgeResultSchema,
	OsWorkspaceSchema,
} from "../schemas/os-workspaces";

export const workspaceLifecycleContract = oc.router({
	archive: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/archive",
			summary: "Archive a Tedix OS workspace",
			description:
				"Archive a workspace. Use acknowledgeDependents to confirm reported references.",
		})
		.route({
			mcp: {
				tool: "archive_os_workspace",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			workspaceIdInput.extend({
				acknowledgeDependents: AcknowledgeDependentsSchema,
			}),
		)
		.output(z.object({ workspace: OsWorkspaceSchema })),
	restore: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/restore",
			summary: "Restore an archived Tedix OS workspace",
			description: "Reactivate a workspace and keep its existing contents.",
		})
		.route({
			mcp: {
				tool: "restore_os_workspace",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceIdInput)
		.output(z.object({ workspace: OsWorkspaceSchema })),
	delete: oc
		.route({
			method: "DELETE",
			path: "/workspaces/{workspaceId}",
			summary: "Permanently delete an archived Tedix OS workspace",
			description:
				"Requires os:admin, or being the owner of a private workspace. Also requires an already-archived workspace, no partner app installation, no retained collaboration proposals, and no unrevoked share links. Cascades its apps; outputs and immutable execution/audit evidence deliberately survive by stable id.",
		})
		.route({
			mcp: {
				tool: "delete_os_workspace",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
		})
		.input(
			workspaceIdInput.extend({
				acknowledgeDependents: AcknowledgeDependentsSchema.describe(
					"Deleting is refused while installations, share links, open collaboration proposals, projects, apps or a factory schedule still point at the workspace; acknowledgeDependents confirms that list.",
				),
			}),
		)
		.output(
			z.object({
				deleted: z.literal(true),
				name: z.string().optional().describe("The deleted workspace's name."),
			}),
		),
	purgeArchived: oc
		.route({
			method: "POST",
			path: "/archived-items/purge",
			summary:
				"Permanently delete archived Tedix OS workspaces, outputs and conversations in bulk",
			description:
				"Requires os:admin; conversations also need the right to delete Home conversations. Applies the same rules as deleting one item at a time and never forces an item: a workspace must be archived, visible to the caller, with no partner app installation, no retained collaboration proposals and no unrevoked share links; an output must be archived, visible, with no retained collaboration proposals and no unrevoked share links; a conversation must be archived or deleted, not pinned, not the main Home thread, without a queued or running turn, and editable by the caller. Items that fail a rule are skipped and counted by reason. dryRun defaults to true and deletes nothing. Each call stops at a work or time budget and reports what is left in `remaining`. An approved call that stops at its budget continues on its own under the same approval, after the last item it examined, until everything it covers is checked, it stops making progress, or the approval expires; the approval request shows the running totals.",
		})
		.route({
			mcp: {
				tool: "purge_archived_os_items",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
		})
		.input(OsArchivedPurgeInputSchema)
		.output(OsArchivedPurgeResultSchema),
	previewArchivedCleanup: oc
		.route({
			method: "POST",
			path: "/archived-items/cleanup-preview",
			summary:
				"Preview which archived Tedix OS workspaces, outputs and conversations a purge would delete",
			description:
				"Read-only. Runs the same checks as purgeArchived with dryRun forced on and deletes nothing, so it needs no approval. Requires os:admin; conversations also need the right to delete Home conversations. Returns eligible and skipped counts by reason, sample ids, and `remaining` when the work or time budget stopped the check early.",
		})
		.route({
			mcp: {
				tool: "preview_archived_os_cleanup",
				kind: "read",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: ["apps:write"],
			},
		})
		.input(OsArchivedPurgeInputSchema.omit({ dryRun: true }))
		.output(OsArchivedPurgeResultSchema),
});
