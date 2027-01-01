import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { PublicGetWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-detail";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import { READ_ONLY, type TediToolSpec } from "./aggregate-tedis-shared";
import { WORK_ITEM_DISPATCHER_TOOLS } from "./aggregate-tedis-work-items-dispatcher";
import { WORK_ITEM_GRAPH_TOOLS } from "./aggregate-tedis-work-items-graph";
import { WORK_ITEM_LIFECYCLE_TOOLS } from "./aggregate-tedis-work-items-lifecycle";

const WORK_ITEMS_LIST_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.list),
);
const GET_WORK_ITEM_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	PublicGetWorkItemInputSchema,
);

export const WORK_ITEM_TOOLS: TediToolSpec[] = [
	...WORK_ITEM_DISPATCHER_TOOLS,
	{
		name: "list_work_items",
		remoteName: "list_work_items",
		description: "List this tedi's organization Work Items.",
		inputSchema: WORK_ITEMS_LIST_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/list",
		// This is an organization-scoped projection. The selected aggregate
		// tedi authenticates the caller but is not part of the list contract.
		includeTediIdParam: false,
		requiresHydratedTedi: true,
	},
	{
		name: "search_work_item_content",
		remoteName: "search_work_item_content",
		description:
			"Find a phrase in task descriptions and comments. Return matching excerpts and comment IDs.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(workItemsContract.searchContent),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/searchContent",
		includeTediIdParam: false,
		requiresHydratedTedi: true,
	},
	{
		name: "get_work_items_by_id",
		remoteName: "get_work_items_by_id",
		description:
			"Read a Work Item, its comments, photos and files, bounded evidence and provider records. Open a file with get_work_item_file.",
		inputSchema: GET_WORK_ITEM_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getById",
	},
	{
		name: "get_work_item_file",
		remoteName: "get_work_item_file",
		description:
			"Open a task photo or file by its file ID. The download requires the caller's credential and task access.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(workItemsContract.getTaskFile),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getTaskFile",
		includeTediIdParam: false,
		requiresHydratedTedi: true,
	},
	...WORK_ITEM_GRAPH_TOOLS,
	...WORK_ITEM_LIFECYCLE_TOOLS,
];
