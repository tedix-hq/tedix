import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	ListProductionWorkersInputSchema,
	ListProductionWorkersOutputSchema,
	QueryProductionLogsInputSchema,
	QueryProductionLogsOutputSchema,
} from "../schemas/production-logs";
import {
	ListProductionReportsInputSchema,
	ListProductionReportsOutputSchema,
	RunProductionReportInputSchema,
	RunProductionReportOutputSchema,
} from "../schemas/production-reports";

export const productionReportsContract = oc.errors(baseErrors).router({
	queryLogs: oc
		.route({
			method: "GET",
			summary: "Read production Worker logs",
			description:
				"Read-only. Returns recent log events of the installation's own Cloudflare Workers as short rows, filtered by Worker, literal text or trace. It cannot change, deploy or delete anything and never returns secrets or raw events. Runs only for the installation's operator organization.",
			mcp: {
				tool: "query_production_logs",
				kind: "read",
				scope: "mcp:observe.read",
			},
		})
		.input(QueryProductionLogsInputSchema)
		.output(QueryProductionLogsOutputSchema),

	listWorkers: oc
		.route({
			method: "GET",
			summary: "List the Workers that run in production",
			description:
				"Read-only. Names the installation's Cloudflare Workers with when each was created and last updated. Shows no code, settings or secrets. Runs only for the installation's operator organization.",
			mcp: {
				tool: "list_production_workers",
				kind: "read",
				scope: "mcp:observe.read",
			},
		})
		.input(ListProductionWorkersInputSchema)
		.output(ListProductionWorkersOutputSchema),

	list: oc
		.route({
			method: "GET",
			summary: "List the reviewed production reports",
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
			summary: "Run a named production report",
			description:
				"Runs one report from the reviewed catalog against production and returns aggregates only: counts, estimates, inventories and query plans, never stored rows or free-form SQL. Reports are read-only unless their description starts with Writes; a writing report also needs the installation's write grant for your executor. The caller must hold an active admitted Attempt on workItemId; a dated receipt with the result is posted on that Work Item. Platform reports run only for the installation's operator organization. A report that reaches its row or time limit returns complete=false and a nextCursor when it can resume.",
			mcp: {
				tool: "run_production_report",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(RunProductionReportInputSchema)
		.output(RunProductionReportOutputSchema),
});
