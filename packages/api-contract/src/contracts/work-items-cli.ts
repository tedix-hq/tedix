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
			method: "GET",
			path: "/cli/listCliProjection",
			summary: "List Work Items for the CLI board",
		})
		.input(ListWorkCliProjectionInputSchema)
		.output(ListWorkCliProjectionResultSchema),
	getCheckpointProjection: oc
		.route({
			method: "GET",
			path: "/cli/getCheckpointProjection",
			summary: "Read a Work Item’s disposition, project and organization",
		})
		.input(WorkCheckpointProjectionInputSchema)
		.output(WorkCheckpointProjectionSchema),
	listAttemptCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listAttemptCliProjection",
			summary: "Read one page of attempts for a Work Item",
		})
		.input(WorkAttemptCliProjectionInputSchema)
		.output(ListWorkAttemptCliProjectionResultSchema),
	listEvidenceCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listEvidenceCliProjection",
			summary: "Read one page of evidence for a Work Item",
		})
		.input(WorkEvidenceCliLedgerInputSchema)
		.output(ListWorkEvidenceCliProjectionResultSchema),
	listEventCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listEventCliProjection",
			summary: "Read a Work Item’s events after a sequence number",
		})
		.input(WorkCliEventInputSchema)
		.output(ListWorkEventCliProjectionResultSchema),
};
