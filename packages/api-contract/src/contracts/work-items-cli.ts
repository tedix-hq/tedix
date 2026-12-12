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
	WorkCliLedgerInputSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { oc } from "@orpc/contract";

export const workItemCliProcedures = {
	listCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listCliProjection",
			summary: "Bounded CLI listCliProjection",
		})
		.input(ListWorkCliProjectionInputSchema)
		.output(ListWorkCliProjectionResultSchema),
	getCheckpointProjection: oc
		.route({
			method: "GET",
			path: "/cli/getCheckpointProjection",
			summary: "Bounded CLI getCheckpointProjection",
		})
		.input(WorkCheckpointProjectionInputSchema)
		.output(WorkCheckpointProjectionSchema),
	listAttemptCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listAttemptCliProjection",
			summary: "Bounded CLI listAttemptCliProjection",
		})
		.input(WorkAttemptCliProjectionInputSchema)
		.output(ListWorkAttemptCliProjectionResultSchema),
	listEvidenceCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listEvidenceCliProjection",
			summary: "Bounded CLI listEvidenceCliProjection",
		})
		.input(WorkCliLedgerInputSchema)
		.output(ListWorkEvidenceCliProjectionResultSchema),
	listEventCliProjection: oc
		.route({
			method: "GET",
			path: "/cli/listEventCliProjection",
			summary: "Bounded CLI listEventCliProjection",
		})
		.input(WorkCliEventInputSchema)
		.output(ListWorkEventCliProjectionResultSchema),
};
