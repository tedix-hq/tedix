import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	ListProductionReportsInputSchema,
	ListProductionReportsOutputSchema,
	RunProductionReportInputSchema,
	RunProductionReportOutputSchema,
} from "../schemas/production-reports";

export const productionReportsContract = oc.errors(baseErrors).router({
	list: oc
		.route({
			method: "GET",
			summary: "List the reviewed read-only production reports",
			description:
				"Arguments are optional: pass {} or the workItemId and attemptId you will run a report for; neither filters the list. The named reports a runner can request instead of waiting for a database operator: what each reads, its scope, its row and time limits, and whether this organization can run it now. To run one, call run_production_report with its id and your Work Item and Attempt.",
			mcp: {
				tool: "list_production_reports",
				kind: "read",
				scope: "mcp:work.read",
			},
		})
		.input(ListProductionReportsInputSchema)
		.output(ListProductionReportsOutputSchema),

	run: oc
		.route({
			method: "POST",
			summary: "Run a named read-only production report",
			description:
				"Runs one report from the reviewed catalog against production and returns aggregates only: counts, estimates, inventories and query plans, never stored rows or free-form SQL. The caller must hold an active admitted Attempt on workItemId; a dated receipt with the result is posted on that Work Item. Platform reports run only for the installation's operator organization. A report that reaches its row or time limit returns complete=false and a nextCursor when it can resume.",
			mcp: {
				tool: "run_production_report",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(RunProductionReportInputSchema)
		.output(RunProductionReportOutputSchema),
});
