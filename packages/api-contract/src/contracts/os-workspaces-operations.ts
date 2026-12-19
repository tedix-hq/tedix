import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	OsWorkspaceChangeRecordsInputSchema,
	OsWorkspaceChangeRecordsExportSchema,
} from "../schemas/os-workspace-change-records";
import {
	WorkspaceConversationChargesInputSchema,
	WorkspaceConversationChargesSchema,
	WorkspaceRecoveryDrillInputSchema,
	WorkspaceRecoveryDrillResultSchema,
} from "../schemas/os-workspaces";

export const workspaceOperationsContract = oc.router({
	rehearseStorageRecovery: oc
		.route({
			method: "POST",
			path: "/workspaces/storage-recovery-drill",
			summary:
				"Rehearse workspace SQLite, document, execution receipt, and app state mutation recovery in a disposable EU fixture",
			description:
				"Machine-agent only. Use one drill ID for prepare, restore and verify. Prepare copies the document and sheet bodies to a separate backup prefix; restore deletes the live bodies, copies them back from that backup and returns `restarting` while the disposable object restarts. Verify then reads the restored bodies without rewriting them, and only its result determines whether recovery succeeded. No existing workspace can be targeted.",
		})
		.route({
			mcp: {
				tool: "rehearse_workspace_storage_recovery",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(WorkspaceRecoveryDrillInputSchema)
		.output(WorkspaceRecoveryDrillResultSchema),
	conversationCharges: oc
		.route({
			mcp: {
				tool: "get_workspace_conversation_charges",
				renameFrom: "workspaces_conversation_charges",
				endpointScope: "mcp:settings.read",
			},
			method: "GET",
			path: "/workspaces/{workspaceId}/conversation-charges",
			summary:
				"Read a workspace conversation's settled credits for the current billing period",
		})
		.input(WorkspaceConversationChargesInputSchema)
		.output(WorkspaceConversationChargesSchema),
	changeRecords: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/change-records",
			summary: "List and count workspace change records",
			description:
				"Read the binding-call ledger for a time range and return a JSON export page plus the full range count. Follow nextAfterSequence with the same range to export remaining records. Requires active membership and workspace read access.",
		})
		.route({
			mcp: {
				tool: "list_os_workspace_change_records",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(OsWorkspaceChangeRecordsInputSchema)
		.output(OsWorkspaceChangeRecordsExportSchema),
});
