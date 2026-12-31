import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import {
	AttachWorkItemSourceInputSchema,
	AttachWorkItemSourceResultSchema,
	ListWorkItemSourcesInputSchema,
	ListWorkItemSourcesResultSchema,
	ReconcileWorkItemSourcesInputSchema,
	ReconcileWorkItemSourcesResultSchema,
	RemoveWorkItemSourceInputSchema,
	RemoveWorkItemSourceResultSchema,
} from "../schemas/work-item-sources";
import {
	ListWorkItemRelationsInputSchema,
	ListWorkItemRelationsResultSchema,
} from "../schemas/work-item-graph";
import {
	GetOrgGraphHealthInputSchema,
	GetWorkGraphHealthInputSchema,
	OrgGraphHealthReportSchema,
	RunWorkGraphStewardInputSchema,
	WorkGraphHealthReportSchema,
	WorkGraphStewardOutcomeSchema,
} from "@tedix/api-contract/schemas/work-graph-health";
import {
	ListWorkActivityInputSchema,
	ListWorkActivityResultSchema,
} from "@tedix/api-contract/schemas/work-activity";
import { oc } from "@orpc/contract";

export const workItemGraphProcedures = {
	getWorkGraphHealth: oc
		.route({
			mcp: {
				tool: "get_work_graph_health",
				kind: "read",
				nameScopes: { get_work_graph_health: "mcp:work" },
			},
			method: "GET",
			path: "/work-graph/health",
			summary: "Work-graph health report",
		})
		.input(GetWorkGraphHealthInputSchema)
		.output(WorkGraphHealthReportSchema),

	runWorkGraphSteward: oc
		.route({
			mcp: {
				tool: "run_work_graph_steward",
				kind: "destructive",
				nameScopes: { run_work_graph_steward: "mcp:work" },
			},
			method: "POST",
			path: "/work-graph/steward",
			summary: "Run the work-graph steward",
		})
		.input(RunWorkGraphStewardInputSchema)
		.output(WorkGraphStewardOutcomeSchema),

	getOrgGraphHealth: oc
		.route({
			mcp: {
				tool: "get_org_graph_health",
				kind: "read",
				nameScopes: { get_org_graph_health: "mcp:work" },
			},
			method: "GET",
			path: "/org-graph/health",
			summary: "Org graph health (blocked-work dependency analysis)",
		})
		.input(GetOrgGraphHealthInputSchema)
		.output(OrgGraphHealthReportSchema),

	listRelations: oc
		.route({
			method: "GET",
			path: "/relations",
			summary: "List Work Item dependency edges",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(ListWorkItemRelationsInputSchema)
		.output(ListWorkItemRelationsResultSchema),

	attachWorkItemSource: oc
		.route({
			method: "POST",
			path: "/sources",
			summary: "Attach an external source to a project or work item",
		})
		.input(AttachWorkItemSourceInputSchema)
		.output(AttachWorkItemSourceResultSchema),

	removeWorkItemSource: oc
		.route({
			method: "POST",
			path: "/sources/remove",
			summary: "Remove a pasted source link from a task",
		})
		.input(RemoveWorkItemSourceInputSchema)
		.output(RemoveWorkItemSourceResultSchema),

	listWorkItemSources: oc
		.route({
			method: "GET",
			path: "/sources",
			summary: "List external sources attached to work",
		})
		.input(ListWorkItemSourcesInputSchema)
		.output(ListWorkItemSourcesResultSchema),

	reconcileWorkItemSources: oc
		.route({
			method: "POST",
			path: "/sources/reconcile",
			summary: "Reconcile attached sources against what a sweep observed",
		})
		.input(ReconcileWorkItemSourcesInputSchema)
		.output(ReconcileWorkItemSourcesResultSchema),

	listActivity: oc
		.route({
			mcp: { nameScopes: { list_activity: "mcp:work" } },
			method: "GET",
			path: "/activity",
			summary:
				"Get the six Desktop Work Insights totals by date (Changes released, Changes saved, Tasks closed, Runs started, Reviews failed, Tasks reopened), including zeros and a scoped report link. Also lists Work history or polls after a checkpoint.",
		})
		.input(ListWorkActivityInputSchema)
		.output(ListWorkActivityResultSchema),
};
