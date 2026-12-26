import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { OsWorkspaceMemoryExportInputSchema } from "../schemas/os-workspace-change-records";
import { workspaceIdInput } from "../schemas/os-workspace-procedure-schemas";
import {
	MemoryExportBundleSchema,
	WorkspaceBriefSchema,
	WorkspaceMemoryDecisionSchema,
	WorkspaceMemoryModeSchema,
} from "../schemas/memory-revision";
import {
	MemoryPolicyReadInputSchema,
	MemoryPolicyRollbackInputSchema,
	MemoryPolicySaveInputSchema,
	MemoryPolicySaveResultSchema,
	MemoryPolicyViewSchema,
} from "../schemas/memory-policy";

export const workspaceMemoryContract = oc.router({
	exportMemory: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/memory-export",
			summary: "Export a workspace's memory as a portable bundle",
			description:
				"Return every retained memory revision of the workspace, one JSON revision per line with each key's history oldest first. Each revision carries the content hash of its value. Requires workspace admin access.",
		})
		.route({
			mcp: {
				tool: "export_os_workspace_memory",
				kind: "read",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: ["apps:write"],
			},
		})
		.input(OsWorkspaceMemoryExportInputSchema)
		.output(MemoryExportBundleSchema),
	readBrief: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/brief",
			summary: "Read approved workspace context and pending decisions",
			mcp: { hidden: true },
		})
		.input(workspaceIdInput.strict())
		.output(WorkspaceBriefSchema),
	setMemoryMode: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/memory-mode",
			summary: "Set how a private workspace learns",
			mcp: { hidden: true },
		})
		.input(
			workspaceIdInput.extend({ mode: WorkspaceMemoryModeSchema }).strict(),
		)
		.output(z.object({ mode: WorkspaceMemoryModeSchema })),
	readMemoryPolicy: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/brief/memory-policy",
			summary: "Read a workspace's effective memory policy and its layers",
			mcp: { hidden: true },
		})
		.input(MemoryPolicyReadInputSchema)
		.output(MemoryPolicyViewSchema),
	saveMemoryPolicy: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/memory-policy",
			summary: "Save one layer of the memory policy as a new revision",
			mcp: { hidden: true },
		})
		.input(MemoryPolicySaveInputSchema)
		.output(MemoryPolicySaveResultSchema),
	rollbackMemoryPolicy: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/memory-policy/rollback",
			summary: "Restore an earlier revision of one memory policy layer",
			mcp: { hidden: true },
		})
		.input(MemoryPolicyRollbackInputSchema)
		.output(MemoryPolicySaveResultSchema),
	reviewBriefMemory: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/review",
			summary: "Approve or reject a workspace brief or lesson revision",
			mcp: { hidden: true },
		})
		.input(WorkspaceMemoryDecisionSchema)
		.output(z.object({ reviewed: z.boolean() })),
});
