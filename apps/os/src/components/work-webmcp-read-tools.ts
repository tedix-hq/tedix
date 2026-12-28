import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import type {
	WebMcpToolDef,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import { toWebMcpFailure } from "@/components/webmcp-execute";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { optionalString } from "@tedix/worker-kit/text";
import type { OsApi } from "./work-webmcp-runtime";
import {
	clientOptions,
	loadRuntime,
	workItemDeepLink,
} from "./work-webmcp-runtime";

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 50;

/**
 * Derived from the contract's list input: filter enums (disposition,
 * workKind) and string bounds track the contract automatically. `limit` is
 * declared as a tool-only extra because the contract's pagination `limit` is
 * a coerced field and the tool deliberately pins a tighter cap
 * (MAX_LIST_LIMIT) than the contract's 100.
 */
const LIST_WORK_ITEMS_SCHEMA = deriveToolSchema(
	contractInputSchema(workItemsContract.list),
	{
		pick: ["disposition", "workKind", "projectId", "titleContains"],
		override: {
			disposition: { description: "Filter by lifecycle disposition." },
			workKind: { description: "Filter by kind of work." },
			projectId: { description: "Filter to one project." },
			titleContains: { description: "Words the title contains, in any order." },
		},
		extra: {
			limit: {
				type: "integer",
				minimum: 1,
				maximum: MAX_LIST_LIMIT,
				description: `Rows to return (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}).`,
			},
		},
	},
);

type WorkItemsListInput = NonNullable<
	Parameters<OsApi["workItems"]["list"]>[0]
>;

export function buildWorkItemReadTools(): WebMcpToolDef[] {
	const listWorkItems: WebMcpToolDef = {
		name: "list_work_items",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"List Tedix work items — bounded tasks executed by the organization's tedis — as the compact rows the human sees on the Work queue.",
		inputSchema: LIST_WORK_ITEMS_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const { api } = await loadRuntime();
				const rawLimit = args["limit"];
				const limit =
					typeof rawLimit === "number" && Number.isFinite(rawLimit)
						? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_LIST_LIMIT)
						: DEFAULT_LIST_LIMIT;
				const input = {
					limit,
					...(optionalString(args["disposition"])
						? { disposition: args["disposition"] }
						: {}),
					...(optionalString(args["workKind"])
						? { workKind: args["workKind"] }
						: {}),
					...(optionalString(args["projectId"])
						? { projectId: args["projectId"] }
						: {}),
					...(optionalString(args["titleContains"])
						? { titleContains: args["titleContains"] }
						: {}),
				} as WorkItemsListInput;
				const result = await api.osApi.workItems.list(
					input,
					...clientOptions(executeOptions),
				);
				return webMcpResult({
					items: result.data.map((item) => ({
						id: item.id,
						title: item.title,
						disposition: item.disposition,
						workKind: item.workKind,
						workClass: item.workClass,
						deepLink: workItemDeepLink(item.id),
					})),
					pagination: result.pagination,
				});
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const getWorkItem: WebMcpToolDef = {
		name: "get_work_item",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"Read one Tedix work item in the detail the human sees on its Work board page: title, state, acceptance claims, and the latest comments.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					format: "uuid",
					description: "Work item id.",
				},
			},
			required: ["id"],
		},
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const id = optionalString(args["id"]);
				if (!id) return webMcpError("id is required");
				const { api } = await loadRuntime();
				const { workItem, comments, commentCount } =
					await api.osApi.workItems.getById(
						{ id },
						...clientOptions(executeOptions),
					);
				return webMcpResult(
					{
						id: workItem.id,
						title: workItem.title,
						description: workItem.description,
						disposition: workItem.disposition,
						workKind: workItem.workKind,
						workClass: workItem.workClass,
						priority: workItem.priority,
						riskLevel: workItem.riskLevel,
						projectId: workItem.projectId,
						objectiveId: workItem.objectiveId,
						doneLooksLike: workItem.acceptanceContract?.doneLooksLike ?? null,
						commentsCount: commentCount ?? comments.length,
						latestComments: comments.slice(-3).map((comment) => ({
							authorType: comment.authorType,
							body:
								comment.body.length > 300
									? `${comment.body.slice(0, 300)}…`
									: comment.body,
							createdAt: comment.createdAt,
						})),
					},
					workItemDeepLink(workItem.id),
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	return [listWorkItems, getWorkItem];
}
