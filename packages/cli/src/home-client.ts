import { NativeCallScope } from "./home-client-native-scope";
import type { ChannelSubscription, EventStreamFrame } from "./event-channel";
import {
	askHome,
	cancelHomeRun,
	deleteConversation,
	listHomeConversations,
	listKernelTraceBundles,
	pinConversation,
	readChildRunEvidence,
	readChildRunTree,
	readDelegatedTediTraces,
	readHomeConversationTitle,
	readHomeMessages,
	readHomeRun,
	readHomeRunEvents,
	readHomeRunSet,
	readHomeRunSummary,
	readHomeTrace,
	renameConversation,
	respondHomeApproval,
	retryDelegation,
	runCode,
	runCodeWithDestructiveApproval,
	steerHomeRun,
	type AskHomeInput,
	type ListHomeConversationsInput,
	type ListKernelTraceBundlesInput,
	type ReadChildRunEvidenceInput,
	type ReadChildRunTreeInput,
	type ReadHomeMessagesInput,
	type ReadHomeRunEventsInput,
	type ReadHomeRunSetInput,
} from "./home-client-home-api";
import {
	HomeClientTransport,
	type TedixHomeClientOptions,
} from "./home-client-transport";
import {
	cancelTask,
	getTask,
	resolveTaskResult,
	updateTask,
} from "./home-client-tasks";
import {
	type HomeRunEventsPage,
	isExpiredSessionError,
	unwrapToolResult,
} from "./home-payload";
import type { McpTaskState } from "@tedix/mcp-shared/tasks";
import { resendPreDispatchToolRefusals } from "./gateway-retry";

export const DEFAULT_TEDIX_MCP_URL = "https://tedix-unified.mcp.tedix.dev/mcp";

export interface McpCallOptions {
	/** Explicit approval for this call's MRTR and Task input rounds only. */
	destructiveApprovalReason?: string;
	/** Fresh command-local identity; completed protocol capability only. */
	protocolSequence?: object;
	/** Raw bytes across every input/task response in this logical call. */
	maxResponseBytes?: number;
	/** Full saved revision reads use the Output wire size bound. */
	responseProfile?: "output-read";
	/** Absolute caller deadline; task/input/progress cannot renew it. */
	deadlineAt?: number;
	/** Additional bound starting at the first tools/call POST, after setup. */
	sendDeadline?: () => number;
	timeoutMs?: number;
	/** Set internally so one expired-session renewal never retries twice. */
	retriedAfterSessionRefresh?: boolean;
	/** Abort a task-backed call and request upstream tasks/cancel. */
	signal?: AbortSignal;
	/** Retry this idempotent read once when the shared MCP connection drops. */
	retryable?: boolean;
}

export class TedixHomeClient {
	readonly #transport: HomeClientTransport;
	#destructiveApprovalReason: string | undefined;
	#destructiveCallTail: Promise<void> = Promise.resolve();

	constructor(options: TedixHomeClientOptions) {
		this.#transport = new HomeClientTransport(options);
	}

	/** Tear down the shared MCP connection. Safe to call multiple times. */
	async close(): Promise<void> {
		return this.#transport.close();
	}

	getTimeoutMs(): number {
		return this.#transport.getTimeoutMs();
	}

	async callTool<T = unknown>(
		toolName: string,
		args: Record<string, unknown>,
		options: McpCallOptions = {},
	): Promise<T> {
		if (options.maxResponseBytes === undefined)
			return this.#callToolScoped<T>(toolName, args, options);
		const frozenArgs = structuredClone(args);
		const frozenOptions = { ...options };
		const scope = new NativeCallScope(
			frozenOptions,
			this.#transport.getTimeoutMs(),
		);
		try {
			return await this.#callToolScoped<T>(
				toolName,
				frozenArgs,
				{ ...frozenOptions, signal: scope.signal },
				scope,
			);
		} finally {
			scope.close();
		}
	}

	async callToolWithDestructiveApproval<T = unknown>(
		toolName: string,
		args: Record<string, unknown>,
		reason: string,
		options: McpCallOptions,
	): Promise<T> {
		const frozenArgs = structuredClone(args),
			frozenOptions = { ...options };
		const deadlineAt = Math.min(
			Date.now() + (options.timeoutMs ?? this.#transport.getTimeoutMs()),
			options.deadlineAt ?? Infinity,
		);
		const queueScope = new NativeCallScope(
			{ ...frozenOptions, deadlineAt },
			this.#transport.getTimeoutMs(),
		);
		try {
			return await this.#withDestructiveApproval(
				reason,
				() =>
					this.callTool<T>(toolName, frozenArgs, {
						...frozenOptions,
						deadlineAt,
						destructiveApprovalReason: reason,
						retryable: false,
					}),
				queueScope,
			);
		} finally {
			queueScope.close();
		}
	}

	async #callToolScoped<T = unknown>(
		toolName: string,
		args: Record<string, unknown>,
		options: McpCallOptions,
		scope?: NativeCallScope,
	): Promise<T> {
		// A tool error that says the gateway refused before dispatch is resent;
		// no other tool-level error is.
		return resendPreDispatchToolRefusals(
			() => this.#callToolAttempt<T>(toolName, args, options, scope),
			{
				signal: options.signal,
				deadlineAt: scope?.deadlineAt ?? options.deadlineAt,
			},
		);
	}

	async #callToolAttempt<T = unknown>(
		toolName: string,
		args: Record<string, unknown>,
		options: McpCallOptions,
		scope?: NativeCallScope,
	): Promise<T> {
		// unwrap runs outside the connection retry so a tool-level isError is
		// never retried there.
		try {
			scope?.guard();
			const result = await this.#transport.rawCall(
				toolName,
				args,
				options,
				scope,
			);
			const resolving = resolveTaskResult(
				this.#transport,
				result,
				options,
				scope,
			);
			const resolved = scope ? await scope.wait(resolving) : await resolving;
			scope?.guard();
			return unwrapToolResult(resolved, toolName) as T;
		} catch (error) {
			// An access token that expires mid-call is rejected by the API as an
			// oRPC UNAUTHORIZED inside an otherwise successful tool call, NOT as a
			// transport 401 — so the SDK's own refresh-on-401 never sees it. The
			// proactive renewal in resolveStoredLoginAuth covers the common case;
			// this covers a call that outlives its token, which the pre-flight skew
			// cannot. Exactly one retry, and only after a renewal actually
			// succeeded, so a genuinely unauthorized caller still fails fast.
			if (!options.retriedAfterSessionRefresh && isExpiredSessionError(error)) {
				const renewing = this.#transport.refreshSession();
				const outcome =
					scope && renewing ? await scope.wait(renewing) : await renewing;
				if (outcome === "refreshed" || outcome === "not-needed") {
					return this.#callToolAttempt<T>(
						toolName,
						args,
						{
							...options,
							retriedAfterSessionRefresh: true,
						},
						scope,
					);
				}
			}
			// Some MCP edges express the 429 as a tool-level isError result rather
			// than a transport rejection. Record the same shared read cooldown.
			this.#transport.recordRateLimit(error);
			throw error;
		}
	}

	async getTask(taskId: string, signal?: AbortSignal): Promise<McpTaskState> {
		return getTask(this.#transport, taskId, signal);
	}

	async discoverProtocol(signal?: AbortSignal): Promise<unknown> {
		return this.#transport.rawModernRequest("server/discover", {}, signal);
	}

	/**
	 * Send one JSON-RPC request, by method name, to the selected gateway and
	 * return its result. Authentication comes from this client's stored login;
	 * the caller never sees a credential.
	 */
	async rawRequest(
		method: string,
		params: Record<string, unknown> = {},
		options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
	): Promise<unknown> {
		if (method !== "server/discover") {
			await this.#transport.ensureModernProtocol(options.signal);
		}
		return this.#transport.rawModernRequest(
			method,
			params,
			options.signal,
			undefined,
			options.headers,
		);
	}

	/**
	 * Open an `events/stream` push stream on the selected gateway. Returns null
	 * when the gateway does not offer stream delivery (the JSON-RPC
	 * method-not-found answer), so callers keep polling. The returned iterable
	 * yields parsed `notifications/events` frames until the server closes the
	 * response or the signal aborts it.
	 */
	async openEventStream(
		subscriptions: ChannelSubscription[],
		options: { signal?: AbortSignal } = {},
	): Promise<AsyncIterable<EventStreamFrame> | null> {
		return this.#transport.openEventStream(subscriptions, options);
	}

	async readResource(uri: string, signal?: AbortSignal): Promise<unknown> {
		await this.#transport.ensureModernProtocol(signal);
		return this.#transport.rawModernRequest("resources/read", { uri }, signal);
	}

	async listResources(cursor?: string, signal?: AbortSignal): Promise<unknown> {
		await this.#transport.ensureModernProtocol(signal);
		return this.#transport.rawModernRequest(
			"resources/list",
			cursor ? { cursor } : {},
			signal,
		);
	}

	async updateTask(
		taskId: string,
		inputResponses: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<void> {
		return updateTask(this.#transport, taskId, inputResponses, signal);
	}

	async cancelTask(taskId: string): Promise<void> {
		return cancelTask(this.#transport, taskId);
	}

	async askHome(
		input: AskHomeInput,
		options: McpCallOptions = {},
	): Promise<unknown> {
		return askHome(this.#transport, input, options);
	}

	async renameConversation(input: {
		conversationId: string;
		title: string;
	}): Promise<unknown> {
		return renameConversation.call(this, input);
	}

	async pinConversation(input: {
		conversationId: string;
		pinned: boolean;
	}): Promise<unknown> {
		return pinConversation.call(this, input);
	}

	async deleteConversation(input: {
		conversationId: string;
	}): Promise<unknown> {
		return deleteConversation.call(this, input);
	}

	async runCode(source: string): Promise<unknown> {
		return runCode.call(this, source);
	}

	async runCodeWithDestructiveApproval(
		source: string,
		reason: string,
	): Promise<unknown> {
		return runCodeWithDestructiveApproval.call(
			this,
			(reason, call) => this.#withDestructiveApproval(reason, call),
			source,
			reason,
		);
	}

	async respondHomeApproval(input: {
		homeRunId: string;
		decision: "approve" | "reject";
		note?: string;
	}): Promise<unknown> {
		return respondHomeApproval.call(this, input);
	}

	async retryDelegation(workItemId: string): Promise<unknown> {
		return retryDelegation.call(this, workItemId);
	}

	async cancelHomeRun(input: {
		homeRunId: string;
		reason?: string;
	}): Promise<unknown> {
		return cancelHomeRun.call(
			this,
			(reason, call) => this.#withDestructiveApproval(reason, call),
			input,
		);
	}

	async steerHomeRun(input: {
		homeRunId: string;
		instruction: string;
	}): Promise<unknown> {
		return steerHomeRun.call(this, input);
	}

	/** One run's summary fields, small enough that the gateway never hands back a result handle. */
	async readHomeRunSummary(homeRunId: string): Promise<unknown> {
		return readHomeRunSummary.call(this, homeRunId);
	}
	async readHomeRun(homeRunId: string, signal?: AbortSignal): Promise<unknown> {
		return readHomeRun.call(this, homeRunId, signal);
	}
	async readHomeMessages(input: ReadHomeMessagesInput): Promise<unknown> {
		return readHomeMessages.call(this, input);
	}
	async readHomeRunSet(input: ReadHomeRunSetInput): Promise<unknown> {
		return readHomeRunSet.call(this, input);
	}
	async readHomeConversationTitle(
		conversationId: string,
	): Promise<string | undefined> {
		return readHomeConversationTitle.call(this, conversationId);
	}
	async listHomeConversations(
		input: ListHomeConversationsInput,
	): Promise<unknown> {
		return listHomeConversations.call(this, input);
	}
	async readDelegatedTediTraces(input: {
		tediId: string;
		runId?: string;
		limit?: number;
	}): Promise<unknown> {
		return readDelegatedTediTraces.call(this, input);
	}
	async listKernelTraceBundles(
		input: ListKernelTraceBundlesInput,
	): Promise<unknown> {
		return listKernelTraceBundles.call(this, input);
	}
	async readHomeTrace(homeRunId: string): Promise<unknown> {
		return readHomeTrace.call(this, homeRunId);
	}
	async readChildRunEvidence(
		input: ReadChildRunEvidenceInput,
	): Promise<unknown> {
		return readChildRunEvidence.call(this, input);
	}
	async readChildRunTree(input: ReadChildRunTreeInput): Promise<unknown> {
		return readChildRunTree.call(this, input);
	}
	async readHomeRunEvents(
		input: ReadHomeRunEventsInput,
		signal?: AbortSignal,
	): Promise<HomeRunEventsPage> {
		return readHomeRunEvents.call(this, input, signal);
	}

	async #withDestructiveApproval<T>(
		reasonInput: string,
		call: () => Promise<T>,
		queueScope?: NativeCallScope,
	): Promise<T> {
		const reason = reasonInput.trim();
		if (!reason) throw new Error("A destructive approval reason is required");
		// The MCP SDK owns a single connection-level elicitation handler. Serialize
		// destructive calls so each server-initiated prompt observes only its own
		// explicit local reason, never another concurrent destructive call's reason.
		const previous = this.#destructiveCallTail;
		let release: (() => void) | undefined;
		this.#destructiveCallTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			if (queueScope) await queueScope.wait(previous);
			else await previous;
		} catch (error) {
			// A withdrawn queued call still preserves the predecessor fence for
			// the next caller; it never installs a reason or starts a tool call.
			void previous.finally(() => release?.());
			throw error;
		}
		this.#destructiveApprovalReason = reason;
		try {
			return await call();
		} finally {
			this.#destructiveApprovalReason = undefined;
			release?.();
		}
	}
}
