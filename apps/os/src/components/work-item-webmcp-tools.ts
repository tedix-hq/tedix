import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import { publicWorkResponse } from "@tedix/api-contract/utils/work-billing-notes";
import * as z from "zod";
import type {
	WebMcpToolDef,
	WebMcpToolExecuteOptions,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import { toWebMcpFailure } from "@/components/webmcp-execute";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { errorMessage } from "@tedix/worker-kit/error-message";

/**
 * Context-bound WebMCP tools for the work-item detail page: the tools close
 * over the item the human is currently looking at, so an in-page agent reads
 * and comments on exactly that item without ever taking an id argument. The
 * scope key includes the id, so navigating between items replaces the scope.
 *
 * Read-only except for comments; there is no accept/start/settle/decide tool.
 *
 * `@/lib/api` reads `window.location` at module scope, so it (and
 * `@/lib/query-options/work`, which imports it) is loaded lazily at execute
 * time. This keeps the component tree importable in a node test environment.
 */

type ApiModule = typeof import("@/lib/api");
type OptionsModule = typeof import("@/lib/query-options/work");

interface WorkItemWebMcpRuntime {
	api: ApiModule;
	options: OptionsModule;
}

let runtime: Promise<WorkItemWebMcpRuntime> | null = null;

const clientOptions = (options?: WebMcpToolExecuteOptions) =>
	options?.signal ? ([{ signal: options.signal }] as const) : ([] as const);
const loadRuntime = (): Promise<WorkItemWebMcpRuntime> =>
	(runtime ??= Promise.all([
		import("@/lib/api"),
		import("@/lib/query-options/work"),
	]).then(([api, options]) => ({ api, options })));

const EVENT_PAYLOAD_SUMMARY_LENGTH = 200;
const eventPageSchema = contractInputSchema(workItemsContract.listEvents).pick({
	afterSequence: true,
});
const ledgerPageSchema = z
	.object({ cursor: WorkFactoryProjectionCursorSchema.optional() })
	.strict();

export interface WorkItemWebMcpDeps {
	queryClient: QueryClient;
}

function summarizePayload(payload: unknown): string {
	// A browser agent reads this, so it gets no billing figure the person may see.
	const text = JSON.stringify(publicWorkResponse(payload)) ?? "";
	return text.length > EVENT_PAYLOAD_SUMMARY_LENGTH
		? `${text.slice(0, EVENT_PAYLOAD_SUMMARY_LENGTH)}…`
		: text;
}

/** Build the work-item-scope WebMCP tool set. Pure so tests can drive execute(). */
export function buildWorkItemWebMcpTools(
	itemId: string,
	deps: WorkItemWebMcpDeps,
): WebMcpToolDef[] {
	const { queryClient } = deps;
	const deepLink = `/work/items/${itemId}`;

	const getCurrentWorkItem: WebMcpToolDef = {
		name: "get_current_work_item",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"Read the work item currently open on this page — title, state, acceptance claims, readiness verdict, and the latest comments.",
		inputSchema: { type: "object", properties: {} },
		execute: async (_args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const { api } = await loadRuntime();
				const [{ workItem, comments, commentCount }, readiness] =
					await Promise.all([
						api.osApi.workItems.getById(
							{ id: itemId },
							...clientOptions(executeOptions),
						),
						api.osApi.workItems.getReadiness(
							{ id: itemId },
							...clientOptions(executeOptions),
						),
					]);
				return webMcpResult(
					{
						id: workItem.id,
						title: workItem.title,
						disposition: workItem.disposition,
						workKind: workItem.workKind,
						workClass: workItem.workClass,
						doneLooksLike: workItem.acceptanceContract?.doneLooksLike ?? null,
						readiness: {
							state: readiness.state,
							ready: readiness.ready,
							reasons: readiness.reasons.map((reason) => ({
								code: reason.code,
								detail: reason.detail,
							})),
						},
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
					deepLink,
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const commentCurrentWorkItem: WebMcpToolDef = {
		name: "comment_current_work_item",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Add a comment when recording context on the work item currently open on this page. Each call appends a separate comment; a returned commentId is confirmed even when cacheReconciled is false, so inspect the thread before retrying and never repost a confirmed write.",
		inputSchema: {
			type: "object",
			properties: {
				body: {
					type: "string",
					minLength: 1,
					maxLength: 10000,
					description: "Comment text.",
				},
			},
			required: ["body"],
		},
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const body =
					typeof args["body"] === "string" && args["body"].length > 0
						? args["body"]
						: undefined;
				if (!body) return webMcpError("body is required");
				const { api, options } = await loadRuntime();
				let commentId: string;
				try {
					const comment = await api.osApi.workItems.addComment(
						{ id: itemId, body },
						...clientOptions(executeOptions),
					);
					commentId = comment.id;
				} catch (error) {
					return toWebMcpFailure(error);
				}
				try {
					await queryClient.invalidateQueries({
						queryKey: options.workItemDetailQueryOptions(itemId).queryKey,
					});
				} catch (error) {
					return webMcpResult(
						{
							commentId,
							workItemId: itemId,
							cacheReconciled: false,
							note: `Comment ${commentId} is saved on the server; refreshing the local view failed (${errorMessage(error)}). The write is confirmed — do not repost; read the item again or reload to see it.`,
						},
						deepLink,
					);
				}
				return webMcpResult(
					{ commentId, workItemId: itemId, cacheReconciled: true },
					deepLink,
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const listCurrentWorkItemEvidence: WebMcpToolDef = {
		name: "list_current_work_evidence",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"List up to 50 evidence rows for the open work item's acceptance claims. When hasMore is true, pass nextCursor unchanged as cursor to fetch the next page.",
		inputSchema: deriveToolSchema(ledgerPageSchema, {
			pick: ["cursor"],
			override: {
				cursor: {
					description:
						"Opaque nextCursor from the preceding evidence result; omit for the newest page.",
				},
			},
		}),
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const parsed = ledgerPageSchema.safeParse(args);
				if (!parsed.success)
					return webMcpError("Invalid evidence page cursor.");
				const { api } = await loadRuntime();
				const result = await api.osApi.workItems.listEvidence(
					{ id: itemId, limit: 50, ...parsed.data },
					...clientOptions(executeOptions),
				);
				return webMcpResult(
					{
						evidence: result.data.map((row) => ({
							id: row.id,
							claimKey: row.claimKey,
							kind: row.kind,
							uri: row.uri,
							disposition: row.disposition,
							submittedByType: row.submittedByType,
							submittedById: row.submittedById,
							reviewedByType: row.reviewedByType,
							reviewedById: row.reviewedById,
							reviewReason: row.reviewReason,
						})),
						nextCursor: result.nextCursor,
						hasMore: result.nextCursor !== null,
					},
					deepLink,
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const listCurrentWorkItemEvents: WebMcpToolDef = {
		name: "list_current_work_item_events",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"List up to 100 events from the immutable event ledger of the work item currently open on this page. Omit afterSequence for the first page. Pass the returned nextSequence as afterSequence for the next page; stop when nextSequence is null.",
		inputSchema: deriveToolSchema(eventPageSchema, { pick: ["afterSequence"] }),
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const parsed = eventPageSchema.safeParse(args);
				if (!parsed.success)
					return webMcpError("afterSequence must be a non-negative integer.");
				const { api } = await loadRuntime();
				const result = await api.osApi.workItems.listEvents(
					{ id: itemId, limit: 100, ...parsed.data },
					...clientOptions(executeOptions),
				);
				return webMcpResult(
					{
						events: result.events.map((event) => ({
							sequence: event.sequence,
							eventType: event.eventType,
							actorType: event.actorType,
							actorId: event.actorId,
							occurredAt: event.occurredAt,
							payloadSummary: summarizePayload(event.payload),
						})),
						nextSequence: result.nextSequence,
					},
					deepLink,
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const listCurrentWorkItemAttempts: WebMcpToolDef = {
		name: "list_current_work_attempts",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"List up to 50 recorded attempts for the open work item to inspect executors, runtime states and outcomes; heartbeat and expiry describe recorded reservations. Pass nextCursor as cursor for an earlier page.",
		inputSchema: deriveToolSchema(ledgerPageSchema, {
			pick: ["cursor"],
			override: {
				cursor: {
					description:
						"Opaque nextCursor from the preceding attempts result; omit for the newest page.",
					...deriveToolSchema(WorkFactoryProjectionCursorSchema, {
						pick: ["at", "id"],
						override: {
							at: {
								description: "Timestamp from nextCursor.at; copy unchanged.",
							},
							id: {
								description: "Attempt id from nextCursor.id; copy unchanged.",
							},
						},
					}),
				},
			},
		}),
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const parsed = ledgerPageSchema.safeParse(args);
				if (!parsed.success) return webMcpError("Invalid attempt page cursor.");
				const { api } = await loadRuntime();
				const result = await api.osApi.workItems.listAttempts(
					{ id: itemId, limit: 50, ...parsed.data },
					...clientOptions(executeOptions),
				);
				return webMcpResult(
					{
						attempts: result.data.map((attempt) => ({
							id: attempt.id,
							executorType: attempt.executorType,
							executorId: attempt.executorId,
							runtimeState: attempt.runtimeState,
							outcome: attempt.outcome,
							attemptNumber: attempt.attemptNumber,
							startedAt: attempt.startedAt,
							heartbeatAt: attempt.heartbeatAt,
							expiresAt: attempt.expiresAt,
							finishedAt: attempt.finishedAt,
							summary: attempt.summary,
						})),
						nextCursor: result.nextCursor,
						hasMore: result.nextCursor !== null,
					},
					deepLink,
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	return [
		getCurrentWorkItem,
		commentCurrentWorkItem,
		listCurrentWorkItemEvidence,
		listCurrentWorkItemEvents,
		listCurrentWorkItemAttempts,
	];
}

/** Register the context-bound tools for as long as this item's page is open. */
export function useWorkItemWebMcpTools(itemId: string): void {
	const queryClient = useQueryClient();
	useWebMcpTools(
		`work-item:${itemId}`,
		() => buildWorkItemWebMcpTools(itemId, { queryClient }),
		[itemId, queryClient],
	);
}
