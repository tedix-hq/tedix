import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	DESTRUCTIVE,
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
} from "./aggregate-tedis-shared";

const GET_WORK_GRAPH_HEALTH_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(workItemsContract.getWorkGraphHealth),
	);
const RUN_WORK_GRAPH_STEWARD_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(workItemsContract.runWorkGraphSteward),
	);
const GET_ORG_GRAPH_HEALTH_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(workItemsContract.getOrgGraphHealth),
	);
const ATTACH_SOURCE_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.attachWorkItemSource),
);
const LIST_SOURCES_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listWorkItemSources),
);
const RECONCILE_SOURCES_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.reconcileWorkItemSources),
);

export const WORK_ITEM_GRAPH_TOOLS: TediToolSpec[] = [
	{
		name: "get_work_graph_health",
		remoteName: "get_work_graph_health",
		description:
			"Deterministic coherence report over this org's Work Item/project graph. Read-only; each scan is windowed and `truncated` flags a cap hit.",
		inputSchema: GET_WORK_GRAPH_HEALTH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getWorkGraphHealth",
		includeTediIdParam: false,
	},
	{
		name: "run_work_graph_steward",
		remoteName: "run_work_graph_steward",
		description:
			"Detect then (when `apply` is true) SAFELY repair the org work graph: link near-duplicate clusters, transition long-idle unclaimed items to `stale`, and leave `steward_flag` comments on naming/orphan findings. Never cancels a duplicate, deletes, or rewrites titles. `apply=false` (default) previews. Idempotent across re-runs.",
		inputSchema: RUN_WORK_GRAPH_STEWARD_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "workItems/runWorkGraphSteward",
		includeTediIdParam: false,
	},
	{
		name: "get_org_graph_health",
		remoteName: "get_org_graph_health",
		description:
			"Blocked-work dependency analysis over this org's `blocks` graph — the planning-layer 'digital twin' read. Surfaces root blockers (chain heads ranked by transitive downstream impact, via a recursive CTE) with their owners, the blocker tedis holding up the most work (who to unblock first), and a best-effort capability-stall rollup by value-stream/pace-layer. Sibling of get_work_graph_health (coherence) but for dependency stalls. Read-only, org-scoped, cycle-safe, capped.",
		inputSchema: GET_ORG_GRAPH_HEALTH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getOrgGraphHealth",
		includeTediIdParam: false,
	},
	{
		name: "attach_work_item_source",
		remoteName: "attach_work_item_source",
		description:
			"Attach an external source (Notion page, Gmail thread, Drive file) to a project or Work Item as a source-graph edge. Stores IDENTITY only — provider, external id, url, title, and a caller-computed content hash — never the source content, so the connector stays the system of record. Idempotent: re-attaching an unchanged hash refreshes the freshness check, a moved hash flags the source changed, and a tombstoned source is revived.",
		inputSchema: ATTACH_SOURCE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/attachWorkItemSource",
	},
	{
		name: "remove_work_item_source",
		remoteName: "remove_work_item_source",
		description:
			"Remove a pasted source link from a task by its source ID. This leaves the target and its access rules intact. List task sources to get the source ID.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(workItemsContract.removeWorkItemSource),
		),
		annotations: MUTATING,
		rpcEndpoint: "workItems/removeWorkItemSource",
	},
	{
		name: "list_work_item_sources",
		remoteName: "list_work_item_sources",
		description:
			"List the external sources attached to a project or Work Item, with a freshness report (counts by state, oldest check, never-checked). Tombstoned sources are excluded by default so a brief never renders a dead link.",
		inputSchema: LIST_SOURCES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listWorkItemSources",
	},
	{
		name: "reconcile_work_item_sources",
		remoteName: "reconcile_work_item_sources",
		description:
			"Reconcile attached sources against what a sweep observed. Pass EVERY external id seen for the provider: anything attached and absent is marked missing, then tombstoned once it has stayed missing past the grace window. Absence means deletion, so never call this with a partial result set — skip the provider instead. Supports dryRun.",
		inputSchema: RECONCILE_SOURCES_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/reconcileWorkItemSources",
	},
];
