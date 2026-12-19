import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import type { McpCallOptions } from "./home-client-options";
import type { HomeClientTransport } from "./home-client-transport";
import { McpCreateTaskResultSchema } from "@tedix/api-contract/schemas/mcp-tasks";
import { McpTaskResponseError } from "@tedix/mcp-shared/task-polling";
import {
	normalizeCodeResult,
	resolveCodeResult as resolveGatewayCodeResult,
} from "./code-result";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	HOME_MESSAGES_PAGE,
	HOME_RUN_SET_PAGE,
	unwrapToolResult,
} from "./home-payload";
import {
	HOME_RUN_EVENTS_PAGE,
	HOME_RUN_EVENTS_START,
	type HomeRunEventsPage,
	parseHomeRunEventsPage,
} from "./home-run-events";
import { homePayloadFromTask } from "./home-task-payload";

export interface AskHomeInput {
	content: string;
	conversationId: string;
	delegateToTediId?: string;
	/** Exact verify command the delegated tedi must run and quote before it reports. */
	verifyCommand?: string;
	metadata?: Record<string, unknown>;
}

export interface ReadHomeMessagesInput {
	conversationId: string;
	cursor?: string;
	limit?: number;
}

export interface ReadHomeRunSetInput {
	conversationId: string;
	limit?: number;
}

export interface ListHomeConversationsInput {
	channel?: string;
	cursor?: string;
	includeArchived?: boolean;
	limit?: number;
	search?: string;
}

export interface ListKernelTraceBundlesInput {
	harnessVersionId?: string;
	limit?: number;
	runId?: string;
}

export interface ReadChildRunEvidenceInput {
	artifactLimit?: number;
	childRunId: string;
	delegatedTediId: string;
	limit?: number;
}

export interface ReadChildRunTreeInput {
	conversationId: string;
	limit?: number;
}

export interface ReadHomeRunEventsInput {
	childRunId?: string;
	delegatedTediId?: string;
	homeRunId: string;
	/** Array-index resume cursor as a string. Omit or "0" reads from the start. */
	offset?: string;
	/** Long-poll hint in milliseconds. The server returns sooner when new events arrive. */
	waitMs?: number;
	/** Maximum events in one page. Bounded so the gateway does not truncate the result. */
	limit?: number;
}

type HomeToolClient = {
	callTool(
		toolName: string,
		args: Record<string, unknown>,
		options?: McpCallOptions,
	): Promise<unknown>;
};
type WithDestructiveApproval = (
	reason: string,
	call: () => Promise<unknown>,
) => Promise<unknown>;

export async function callHomeTool(
	this: HomeToolClient,
	toolName: string,
	args: Record<string, unknown>,
	options: McpCallOptions = {},
): Promise<unknown> {
	if (!/^[a-z][a-z0-9_]*$/.test(toolName)) {
		throw new Error(`Invalid Home tool name: ${toolName}`);
	}
	return this.callTool(
		"code",
		{
			code: `async () => await home.${toolName}(${codeModeLiteral(args)})`,
		},
		options,
	);
}

/**
 * Normalize a gateway payload, paging a handle-kept result back in full.
 * Only a result the gateway could not keep stays `truncated: true`, and the
 * callers above then shrink their page as before.
 */
async function resolveCodeResult(this: HomeToolClient, payload: unknown) {
	return resolveGatewayCodeResult(
		(source) => this.callTool("code", { code: source }, { retryable: true }),
		payload,
	);
}

export async function readHomeRun(
	this: HomeToolClient,
	homeRunId: string,
	signal?: AbortSignal,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_home_run",
		{ runId: homeRunId },
		{ retryable: true, signal },
	);
}

/**
 * Read one Home run through its compact projection, so a run with large
 * metadata comes back as fields rather than an oversized-result handle. A
 * gateway without the projection still answers with the full read.
 */
export async function readHomeRunSummary(
	this: HomeToolClient,
	homeRunId: string,
): Promise<unknown> {
	const full = async () => {
		const payload = await callHomeTool.call(
			this,
			"read_home_run",
			{ runId: homeRunId },
			{ retryable: true },
		);
		const normalized = await resolveCodeResult.call(this, payload);
		return normalized.truncated ? payload : normalized.value;
	};
	let payload: unknown;
	try {
		payload = await callHomeTool.call(
			this,
			"read_home_run",
			{ runId: homeRunId, view: "compact" },
			{ retryable: true },
		);
	} catch (error) {
		if (/\bview\b/.test(String((error as Error)?.message))) return full();
		throw error;
	}
	const normalized = await resolveCodeResult.call(this, payload);
	if (normalized.truncated) return payload;
	return isRecord(normalized.value) && isRecord(normalized.value.run)
		? normalized.value
		: full();
}

/**
 * Read Home transcript messages, projected to the fields the CLI renders.
 *
 * A raw `read_home_messages` row carries its whole `runtime.metadata` — the
 * delegation work order, execution requirement, usage — so even TWO rows
 * exceed the Code Mode gateway's result budget and come back as a truncation
 * preview with no messages in it. Project in the server-side read tool so the
 * result is small by construction, and halve the page when it still does not
 * fit (one message with a very long answer can be over budget on its own).
 */
export async function readHomeMessages(
	this: HomeToolClient,
	input: ReadHomeMessagesInput,
): Promise<unknown> {
	let limit = Math.max(1, input.limit ?? HOME_MESSAGES_PAGE);
	while (true) {
		const args = {
			conversationId: input.conversationId,
			...(input.cursor ? { cursor: input.cursor } : {}),
			limit,
		};
		const payload = await callHomeTool.call(
			this,
			"read_home_messages",
			{ ...args, view: "compact" },
			{ retryable: true },
		);
		const normalized = await resolveCodeResult.call(this, payload);
		if (!normalized.truncated) return normalized.value;
		if (limit <= 1) {
			throw new Error(
				`Home message page is too large for the Code Mode gateway to return${
					normalized.truncationHint ? `: ${normalized.truncationHint}` : "."
				}`,
			);
		}
		limit = Math.max(1, Math.floor(limit / 2));
	}
}

/**
 * Read the conversation's run set, projected to the fields the CLI renders.
 *
 * A raw run row carries its whole `runtime.metadata` (execution requirement,
 * redrive input, work orders) so a page of twenty real runs is several times
 * the Code Mode gateway's result budget and comes back as a truncation
 * preview with no runs in it. `tedix status` used to read that preview as an
 * empty conversation. Project in the server-side read tool so the result is
 * small by construction, halve the page while it still does not fit, and
 * return the unwrapped `{ runSet }` payload rather than the gateway envelope.
 */
export async function readHomeRunSet(
	this: HomeToolClient,
	input: ReadHomeRunSetInput,
): Promise<unknown> {
	let limit = Math.max(1, input.limit ?? HOME_RUN_SET_PAGE);
	while (true) {
		const args = { conversationId: input.conversationId, limit };
		const payload = await callHomeTool.call(
			this,
			"read_home_run_set",
			{ ...args, view: "compact" },
			{ retryable: true },
		);
		const normalized = await resolveCodeResult.call(this, payload);
		if (!normalized.truncated) return normalized.value;
		if (limit <= 1) {
			throw new Error(
				`Home run set is too large for the Code Mode gateway to return${
					normalized.truncationHint ? `: ${normalized.truncationHint}` : "."
				}`,
			);
		}
		limit = Math.max(1, Math.floor(limit / 2));
	}
}

export async function readHomeConversationTitle(
	this: HomeToolClient,
	conversationId: string,
): Promise<string | undefined> {
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
		const args = {
			limit: 100,
			includeArchived: true,
			...(cursor ? { cursor } : {}),
		};
		const payload = await callHomeTool.call(
			this,
			"read_conversation_title",
			{ ...args, conversationId },
			{ retryable: true },
		);
		const normalized = normalizeCodeResult(payload);
		if (normalized.truncated || !isRecord(normalized.value))
			throw new Error("Home conversation title read was truncated or invalid");
		const page = normalized.value;
		if (page.found)
			return typeof page.title === "string" ? page.title : undefined;
		cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
		if (!cursor || seenCursors.has(cursor)) break;
		seenCursors.add(cursor);
	}
	return undefined;
}

export async function listHomeConversations(
	this: HomeToolClient,
	input: ListHomeConversationsInput,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"list_conversations",
		{
			...(input.channel ? { channel: input.channel } : {}),
			...(input.cursor ? { cursor: input.cursor } : {}),
			...(input.includeArchived ? { includeArchived: true } : {}),
			...(input.limit ? { limit: input.limit } : {}),
			...(input.search ? { search: input.search } : {}),
		},
		{ retryable: true },
	);
}

export async function readDelegatedTediTraces(
	this: HomeToolClient,
	input: {
		tediId: string;
		runId?: string;
		limit?: number;
	},
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_delegated_tedi_traces",
		{
			tediId: input.tediId,
			...(input.runId ? { runId: input.runId } : {}),
			...(input.limit ? { limit: input.limit } : {}),
		},
		{ retryable: true },
	);
}

export async function listKernelTraceBundles(
	this: HomeToolClient,
	input: ListKernelTraceBundlesInput,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"list_kernel_trace_bundles",
		{
			...(input.harnessVersionId
				? { harnessVersionId: input.harnessVersionId }
				: {}),
			...(input.limit ? { limit: input.limit } : {}),
			...(input.runId ? { runId: input.runId } : {}),
		},
		{ retryable: true },
	);
}

export async function readHomeTrace(
	this: HomeToolClient,
	homeRunId: string,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_home_trace",
		{ runId: homeRunId },
		{ retryable: true },
	);
}

export async function readChildRunEvidence(
	this: HomeToolClient,
	input: ReadChildRunEvidenceInput,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_child_run_evidence",
		{
			childRunId: input.childRunId,
			delegatedTediId: input.delegatedTediId,
			...(input.artifactLimit ? { artifactLimit: input.artifactLimit } : {}),
			...(input.limit ? { limit: input.limit } : {}),
		},
		{ retryable: true },
	);
}

/**
 * Read the conversation's delegated child-run tree, projected to the node
 * fields the CLI renders (a child's preview is the delegated tedi's whole
 * answer, so unprojected nodes overrun the gateway budget together). Returns
 * the unwrapped `{ tree }` payload rather than the gateway envelope, halving
 * the page while the gateway still truncates it.
 */
export async function readChildRunTree(
	this: HomeToolClient,
	input: ReadChildRunTreeInput,
): Promise<unknown> {
	let limit = input.limit ? Math.max(1, input.limit) : undefined;
	while (true) {
		const args = {
			conversationId: input.conversationId,
			...(limit ? { limit } : {}),
		};
		const payload = await callHomeTool.call(
			this,
			"read_child_run_tree",
			{ ...args, view: "compact" },
			{ retryable: true },
		);
		const normalized = await resolveCodeResult.call(this, payload);
		if (!normalized.truncated) return normalized.value;
		if (limit !== undefined && limit <= 1) {
			throw new Error(
				`Home child-run tree is too large for the Code Mode gateway to return${
					normalized.truncationHint ? `: ${normalized.truncationHint}` : "."
				}`,
			);
		}
		limit = Math.max(1, Math.floor((limit ?? HOME_RUN_SET_PAGE) / 2));
	}
}

export async function readHomeRunEvents(
	this: HomeToolClient,
	input: ReadHomeRunEventsInput,
	signal?: AbortSignal,
): Promise<HomeRunEventsPage> {
	const offset = input.offset ?? HOME_RUN_EVENTS_START;
	const start = Number(offset);
	if (!/^[0-9]+$/.test(offset) || !Number.isSafeInteger(start)) {
		throw new Error(
			"Home event offset must be a non-negative safe integer in decimal digits",
		);
	}
	// Home events carry full payloads — a delegation work order or a final
	// report is kilobytes on its own — and the Code Mode gateway replaces any
	// result over its token budget with a preview string. An unpaged read of a
	// real run is therefore truncated by default, which is why this used to
	// return nothing at all. Ask for a bounded slice, and halve it whenever the
	// gateway still says the answer did not fit.
	let limit = Math.max(1, input.limit ?? HOME_RUN_EVENTS_PAGE);
	let lastHint: string | undefined;
	while (true) {
		const payload = await callHomeTool.call(
			this,
			"read_home_run_events",
			{
				runId: input.homeRunId,
				offset: start,
				limit,
				...(typeof input.waitMs === "number" ? { waitMs: input.waitMs } : {}),
				...(input.childRunId ? { childRunId: input.childRunId } : {}),
				...(input.delegatedTediId
					? { delegatedTediId: input.delegatedTediId }
					: {}),
			},
			{ retryable: true, signal },
		);
		// `callHomeTool` runs the read as Code Mode, so `payload` is the gateway
		// envelope `{ executionId, result, logs }`; the page lives under `result`.
		const normalized = await resolveCodeResult.call(this, payload);
		if (!normalized.truncated) {
			return parseHomeRunEventsPage(normalized.value, offset);
		}
		lastHint = normalized.truncationHint;
		if (limit <= 1) {
			// One event that does not fit cannot be paged around. Fail loudly:
			// swallowing this is what turned `tedix tail` into silence.
			throw new Error(
				`Home run event at offset ${start} is too large for the Code Mode gateway to return${
					lastHint ? `: ${lastHint}` : "."
				}`,
			);
		}
		limit = Math.max(1, Math.floor(limit / 2));
	}
}

export async function askHome(
	transport: Pick<HomeClientTransport, "rawCall">,
	input: AskHomeInput,
	options: McpCallOptions = {},
): Promise<unknown> {
	const result = await transport.rawCall(
		"ask",
		{
			content: input.content,
			conversationId: input.conversationId,
			...(input.delegateToTediId
				? { delegateToTediId: input.delegateToTediId }
				: {}),
			...(input.verifyCommand ? { verifyCommand: input.verifyCommand } : {}),
			...(input.metadata ? { metadata: input.metadata } : {}),
		},
		options,
	);
	if (isRecord(result) && result.resultType === "task") {
		const task = McpCreateTaskResultSchema.safeParse(result);
		if (!task.success) {
			throw new McpTaskResponseError("tools/call ask", task.error.issues);
		}
		// A native Task response is already the durable acknowledgement. Do not
		// hide it behind a second Code Mode read: that recreates the blocking
		// request the Tasks extension is designed to avoid and can lose the only
		// authoritative run id when the follow-up request times out.
		// The create acknowledgement can race Home's persist-first run envelope:
		// that row may already say `completed` before the asynchronous turn body
		// has stored its answer. Always enter the tasks/get poll path once so the
		// task handler's durable completion fence owns terminality.
		return homePayloadFromTask({ ...task.data, status: "working" });
	}
	return unwrapToolResult(result, "ask");
}

export async function renameConversation(
	this: HomeToolClient,
	input: {
		conversationId: string;
		title: string;
	},
): Promise<unknown> {
	return callHomeTool.call(this, "rename_conversation", {
		conversationId: input.conversationId,
		title: input.title,
	});
}

export async function pinConversation(
	this: HomeToolClient,
	input: {
		conversationId: string;
		pinned: boolean;
	},
): Promise<unknown> {
	return callHomeTool.call(this, "pin_conversation", {
		conversationId: input.conversationId,
		pinned: input.pinned,
	});
}

export async function deleteConversation(
	this: HomeToolClient,
	input: {
		conversationId: string;
	},
): Promise<unknown> {
	return callHomeTool.call(this, "delete_conversation", {
		conversationId: input.conversationId,
		confirmDestructive: true,
		reason: `CLI delete command for ${input.conversationId}`,
	});
}

/**
 * Run a Code Mode snippet on the gateway's single `code` tool. `source` is a
 * JS async function (e.g. `async () => await discover.search({ query })`)
 * executed in the gateway's V8 sandbox against the org's namespaced tool
 * providers. Returns the unwrapped result, or throws if the code errored.
 */
export async function runCode(
	this: HomeToolClient,
	source: string,
): Promise<unknown> {
	return this.callTool("code", { code: source });
}

/**
 * Run one Code Mode snippet that is expected to invoke a destructive tool.
 *
 * The explicit reason exists only for this serialized call, so the MCP
 * connection's elicitation handler cannot accidentally approve an unrelated
 * concurrent request.
 */
export async function runCodeWithDestructiveApproval(
	this: HomeToolClient,
	withDestructiveApproval: WithDestructiveApproval,
	source: string,
	reason: string,
): Promise<unknown> {
	return withDestructiveApproval(reason, () =>
		this.callTool(
			"code",
			{ code: source },
			{ destructiveApprovalReason: reason },
		),
	);
}

export async function respondHomeApproval(
	this: HomeToolClient,
	input: {
		homeRunId: string;
		decision: "approve" | "reject";
		note?: string;
	},
): Promise<unknown> {
	return callHomeTool.call(this, "respond_home_approval", {
		runId: input.homeRunId,
		decision: input.decision,
		...(input.note ? { note: input.note } : {}),
	});
}

export async function retryDelegation(
	this: HomeToolClient,
	workItemId: string,
): Promise<unknown> {
	return callHomeTool.call(this, "retry_delegation", { workItemId });
}

export async function cancelHomeRun(
	this: HomeToolClient,
	withDestructiveApproval: WithDestructiveApproval,
	input: {
		homeRunId: string;
		reason?: string;
	},
): Promise<unknown> {
	const reason = input.reason?.trim();
	if (!reason) {
		throw new Error("A cancellation reason is required");
	}
	return withDestructiveApproval(reason, () =>
		callHomeTool.call(
			this,
			"cancel_home_run",
			{
				confirmDestructive: true,
				runId: input.homeRunId,
				reason,
			},
			{ destructiveApprovalReason: reason },
		),
	);
}

export async function steerHomeRun(
	this: HomeToolClient,
	input: {
		homeRunId: string;
		instruction: string;
	},
): Promise<unknown> {
	return callHomeTool.call(this, "steer_home_run", {
		runId: input.homeRunId,
		instruction: input.instruction,
	});
}
