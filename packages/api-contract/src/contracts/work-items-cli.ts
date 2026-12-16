import "../utils/mcp-route-meta";
import "@orpc/openapi/extensions/route";
import {
	ListWorkAttemptCliProjectionResultSchema,
	ListWorkCliProjectionInputSchema,
	ListWorkCliProjectionResultSchema,
	ListWorkEventCliProjectionResultSchema,
	ListWorkEvidenceCliProjectionResultSchema,
	WorkAttemptCliProjectionInputSchema,
	WorkCheckpointProjectionInputSchema,
	WorkCheckpointProjectionSchema,
	WorkCliEventInputSchema,
	WorkEvidenceCliLedgerInputSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { oc } from "@orpc/contract";

export const workItemCliProcedures = {
	listCliProjection: oc
		.route({
			mcp: {
				tool: "list_work_item_cli_rows",
				workNamespaceReadOnly: true,
				endpointScope: "mcp:work.read",
			},
			method: "GET",
			path: "/cli/listCliProjection",
			summary: "List Work Items for the CLI board",
		})
		.input(ListWorkCliProjectionInputSchema)
		.output(ListWorkCliProjectionResultSchema),
	getCheckpointProjection: oc
		.route({
			mcp: { tool: "get_work_item_checkpoint", endpointScope: "mcp:work.read" },
			method: "GET",
			path: "/cli/getCheckpointProjection",
			summary: "Read a Work Item’s disposition, project and organization",
		})
		.input(WorkCheckpointProjectionInputSchema)
		.output(WorkCheckpointProjectionSchema),
	listAttemptCliProjection: oc
		.route({
			mcp: {
				tool: "list_work_attempt_cli_rows",
				workNamespaceReadOnly: true,
				endpointScope: "mcp:work.read",
			},
			method: "GET",
			path: "/cli/listAttemptCliProjection",
			summary: "Read one page of attempts for a Work Item",
		})
		.input(WorkAttemptCliProjectionInputSchema)
		.output(ListWorkAttemptCliProjectionResultSchema),
	listEvidenceCliProjection: oc
		.route({
			mcp: {
				tool: "list_work_evidence_cli_rows",
				workNamespaceReadOnly: true,
				endpointScope: "mcp:work.read",
			},
			method: "GET",
			path: "/cli/listEvidenceCliProjection",
			summary: "Read one page of evidence for a Work Item",
		})
		.input(WorkEvidenceCliLedgerInputSchema)
		.output(ListWorkEvidenceCliProjectionResultSchema),
	listEventCliProjection: oc
		.route({
			mcp: {
				tool: "list_work_event_cli_rows",
				workNamespaceReadOnly: true,
				endpointScope: "mcp:work.read",
			},
			method: "GET",
			path: "/cli/listEventCliProjection",
			summary: "Read a Work Item’s events after a sequence number",
		})
		.input(WorkCliEventInputSchema)
		.output(ListWorkEventCliProjectionResultSchema),
};
