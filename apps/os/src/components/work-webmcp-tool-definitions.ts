import type { QueryClient } from "@tanstack/react-query";
import { ListWorkApprovalInboxInputSchema } from "@tedix/api-contract/schemas/work-approvals";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type {
	WebMcpToolDef,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import { toWebMcpFailure } from "@/components/webmcp-execute";
import { deriveToolSchema } from "@/lib/webmcp/derive-schema";
import { optionalString } from "@tedix/worker-kit/text";
import type { OsApi, WorkWebMcpRuntime } from "./work-webmcp-runtime";
import {
	clientOptions,
	loadRuntime,
	workItemDeepLink,
} from "./work-webmcp-runtime";

export { buildWorkItemReadTools } from "./work-webmcp-read-tools";

/**
 * WebMCP tools for the Work board: an in-page browser agent can read the same
 * work items the human is looking at, and file proposals/comments that appear
 * live in the UI because every write invalidates through the app's generated
 * query keys (one-namespace rule — never a hand-written key array).
 *
 * Deliberately human-gated: there is no accept/start/settle tool. A created
 * item lands as `proposed` and waits for a human to accept it on the board.
 */

/**
 * Derived from CreateWorkItemInputSchema: required keys (`title`), caps, the
 * workKind vocabulary (with its contract default), and the workClass enum all
 * track the contract. The pick list is the tool's deliberate exposure subset
 * — ownership/steward/reviewer routing stays server-side.
 */
const CREATE_WORK_ITEM_SCHEMA = deriveToolSchema(CreateWorkItemInputSchema, {
	pick: [
		"title",
		"description",
		"workKind",
		"workClass",
		"objectiveId",
		"projectId",
		"workspaceId",
		"sourceDocumentId",
		"purposeExceptionExpiresAt",
		"idempotencyKey",
	],
	override: {
		title: { description: "Short outcome-focused title." },
		description: {
			description: "What done looks like, context, and constraints.",
		},
		workKind: { description: "Kind of work (defaults to other)." },
		workClass: {
			description:
				"Purpose class. `objective` requires objectiveId; the exception classes require purposeExceptionExpiresAt.",
		},
		objectiveId: {
			description: "Objective this item serves (workClass `objective`).",
		},
		projectId: { description: "Project to file the item under." },
		purposeExceptionExpiresAt: {
			description:
				"ISO expiry for a maintenance/incident/hygiene exception item.",
		},
	},
});

type CreateWorkItemInput = Parameters<OsApi["workItems"]["create"]>[0];
const pendingApprovalPageSchema = ListWorkApprovalInboxInputSchema.pick({
	workItemId: true,
	cursor: true,
});

export function buildWorkItemWriteTools(
	queryClient: QueryClient,
): WebMcpToolDef[] {
	async function invalidateWorkCaches({
		options,
		osQuery,
	}: WorkWebMcpRuntime): Promise<void> {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: options.workReadinessProjectionQueryOptions().queryKey,
			}),
			queryClient.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
		]);
	}

	const createWorkItem: WebMcpToolDef = {
		name: "create_work_item",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Propose a Tedix work item for human acceptance when adding a task to the Work queue. Pass idempotencyKey and send the same key when retrying an uncertain write; without it each call creates a separate proposal.",
		inputSchema: CREATE_WORK_ITEM_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const title = optionalString(args["title"]);
				if (!title) return webMcpError("title is required");
				const runtime = await loadRuntime();
				const { api } = runtime;
				const input = {
					title,
					...(optionalString(args["description"])
						? { description: args["description"] }
						: {}),
					...(optionalString(args["workKind"])
						? { workKind: args["workKind"] }
						: {}),
					...(optionalString(args["workClass"])
						? { workClass: args["workClass"] }
						: {}),
					...(optionalString(args["objectiveId"])
						? { objectiveId: args["objectiveId"] }
						: {}),
					...(optionalString(args["projectId"])
						? { projectId: args["projectId"] }
						: {}),
					...(optionalString(args["workspaceId"])
						? { workspaceId: args["workspaceId"] }
						: {}),
					...(optionalString(args["sourceDocumentId"])
						? { sourceDocumentId: args["sourceDocumentId"] }
						: {}),
					...(optionalString(args["purposeExceptionExpiresAt"])
						? { purposeExceptionExpiresAt: args["purposeExceptionExpiresAt"] }
						: {}),
					...(optionalString(args["idempotencyKey"])
						? { idempotencyKey: args["idempotencyKey"] }
						: {}),
				} as CreateWorkItemInput;
				const created = await api.osApi.workItems.create(
					input,
					...clientOptions(executeOptions),
				);
				await invalidateWorkCaches(runtime);
				return webMcpResult(
					{
						id: created.id,
						title: created.title,
						disposition: created.disposition,
					},
					workItemDeepLink(created.id),
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const commentWorkItem: WebMcpToolDef = {
		name: "comment_work_item",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Add a comment when recording context on a Tedix work item's visible thread. Each call appends a separate comment; inspect the thread before retrying an uncertain write.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					format: "uuid",
					description: "Work item id.",
				},
				body: {
					type: "string",
					minLength: 1,
					maxLength: 10000,
					description: "Comment text.",
				},
			},
			required: ["id", "body"],
		},
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const id = optionalString(args["id"]);
				const body = optionalString(args["body"]);
				if (!id) return webMcpError("id is required");
				if (!body) return webMcpError("body is required");
				const { api, options } = await loadRuntime();
				const comment = await api.osApi.workItems.addComment(
					{ id, body },
					...clientOptions(executeOptions),
				);
				await queryClient.invalidateQueries({
					queryKey: options.workItemDetailQueryOptions(id).queryKey,
				});
				return webMcpResult(
					{ commentId: comment.id, workItemId: id },
					workItemDeepLink(id),
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	return [createWorkItem, commentWorkItem];
}

export function buildWorkApprovalInboxTool(): WebMcpToolDef {
	return {
		name: "list_pending_approvals",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"List up to 50 pending Work approval proposals the person can decide. Pass nextCursor as cursor with the same work item filter to read the next page. Only the person can approve or reject proposals.",
		inputSchema: deriveToolSchema(pendingApprovalPageSchema, {
			pick: ["workItemId", "cursor"],
			override: {
				cursor: {
					description: "Copy nextCursor from the previous result unchanged.",
				},
			},
		}),
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const parsed = pendingApprovalPageSchema.safeParse(args);
				if (!parsed.success)
					return webMcpError("Invalid work item id or approval page cursor.");
				const { api } = await loadRuntime();
				const result = await api.osApi.workApprovals.listInbox(
					{
						limit: 50,
						statuses: ["pending"],
						role: "approver",
						...parsed.data,
					},
					...clientOptions(executeOptions),
				);
				const approvals = result.data
					.filter((row) => row.effectiveStatus === "pending" && row.canDecide)
					.map((row) => ({
						proposalId: row.proposal.id,
						action: row.proposal.action,
						workItemId: row.workItem.id,
						workItemTitle: row.workItem.title,
						requestRationale: row.proposal.requestRationale,
						approverType: row.proposal.approverType,
						approverId: row.proposal.approverId,
						expiresAt: row.proposal.expiresAt,
					}));
				return webMcpResult(
					{ approvals, nextCursor: result.nextCursor, hasMore: result.hasMore },
					"/work?tab=needs-you&type=approvals",
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};
}
