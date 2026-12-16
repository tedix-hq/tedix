import { isRecord } from "@tedix/api-contract/utils/is-record";
import { handleToolCallCounts } from "./tool-call-counts";
import { BillingWallet } from "./billing-wallet";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { InteractionEventSubscriptions } from "./interaction-events";
import { eventErrorPayload } from "./mcp-events-errors";
import { pollEvent } from "./work-events";

const log = createMcpLogger("mcp.subscription.poller");

const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_META_KEY =
	"io.modelcontextprotocol/clientCapabilities";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const TASK_NOTIFICATION_METHOD = "notifications/tasks";
const ACK_NOTIFICATION_METHOD = "notifications/subscriptions/acknowledged";
const TOOLS_LIST_CHANGED_METHOD = "notifications/tools/list_changed";
const PROMPTS_LIST_CHANGED_METHOD = "notifications/prompts/list_changed";
const RESOURCES_LIST_CHANGED_METHOD = "notifications/resources/list_changed";
const RESOURCE_UPDATED_METHOD = "notifications/resources/updated";
const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "cancelled"]);
const DEFAULT_TASK_POLL_INTERVAL_MS = 2_500;
const KEEPALIVE_INTERVAL_MS = 15_000;
const TASK_FETCH_TIMEOUT_MS = 10_000;
const EVENTS_NOTIFICATION_METHOD = "notifications/events";
const EVENT_STREAM_POLL_INTERVAL_MS = 5_000;
const EVENT_STREAM_MAX_PAGES_PER_TICK = 5;
const EVENT_STREAM_MAX_FAILURES = 5;
const TASK_STATUS_VALUES = new Set([
	"working",
	"input_required",
	"completed",
	"cancelled",
	"failed",
]);

/**
 * A `notifications/tasks` payload is a complete DetailedTask snapshot, not an
 * invalidation hint. Reject partial publisher records so the subscription do
 * resolves canonical state through `tasks/get` before emitting them.
 */
export function isCompleteTaskNotificationState(
	value: unknown,
): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	if (typeof value.taskId !== "string" || value.taskId.length === 0)
		return false;
	if (
		typeof value.status !== "string" ||
		!TASK_STATUS_VALUES.has(value.status)
	) {
		return false;
	}
	if (
		typeof value.createdAt !== "string" ||
		typeof value.lastUpdatedAt !== "string" ||
		!Number.isFinite(Date.parse(value.createdAt)) ||
		!Number.isFinite(Date.parse(value.lastUpdatedAt)) ||
		!(
			value.ttlMs === null ||
			(typeof value.ttlMs === "number" &&
				Number.isInteger(value.ttlMs) &&
				value.ttlMs >= 0)
		) ||
		!(
			value.pollIntervalMs === undefined ||
			(typeof value.pollIntervalMs === "number" &&
				Number.isInteger(value.pollIntervalMs) &&
				value.pollIntervalMs >= 0)
		)
	) {
		return false;
	}
	if (value.status === "completed" && !isRecord(value.result)) return false;
	if (value.status === "input_required") {
		if (!isRecord(value.inputRequests)) return false;
		if (Object.keys(value.inputRequests).length === 0) return false;
	}
	if (value.status === "failed") {
		if (!isRecord(value.error)) return false;
		if (
			typeof value.error.code !== "number" ||
			typeof value.error.message !== "string"
		) {
			return false;
		}
	}
	return true;
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

function subscriptionIdMeta(subscriptionId: unknown): Record<string, unknown> {
	return { [SUBSCRIPTION_ID_META_KEY]: subscriptionId };
}

function sseJson(message: Record<string, unknown>): Uint8Array {
	return new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`);
}

function sseComment(comment = "keepalive"): Uint8Array {
	return new TextEncoder().encode(`: ${comment}\n\n`);
}

type NormalizedNotificationFilter = {
	acknowledged: Record<string, unknown>;
	toolsListChanged: boolean;
	promptsListChanged: boolean;
	resourcesListChanged: boolean;
	resourceSubscriptions: string[];
	tasksRequested: boolean;
	taskIds: string[];
	closeWhenTasksTerminal: boolean;
};

function normalizeNotificationFilter(
	params: Record<string, unknown>,
): NormalizedNotificationFilter {
	const requested = isRecord(params.notifications) ? params.notifications : {};
	const acknowledgedNotifications: Record<string, unknown> = {};

	const toolsListChanged = requested.toolsListChanged === true;
	const promptsListChanged = requested.promptsListChanged === true;
	const resourcesListChanged = requested.resourcesListChanged === true;
	if (toolsListChanged) acknowledgedNotifications.toolsListChanged = true;
	if (promptsListChanged) acknowledgedNotifications.promptsListChanged = true;
	if (resourcesListChanged)
		acknowledgedNotifications.resourcesListChanged = true;

	const resourceSubscriptions = [
		...new Set(asStringArray(requested.resourceSubscriptions)),
	].slice(0, 100);
	if (resourceSubscriptions.length > 0) {
		acknowledgedNotifications.resourceSubscriptions = resourceSubscriptions;
	}

	const taskIdsRequested = Array.isArray(requested.taskIds);
	const uniqueTaskIds = [...new Set(asStringArray(requested.taskIds))].slice(
		0,
		25,
	);
	const tasksRequested = taskIdsRequested && uniqueTaskIds.length > 0;
	if (tasksRequested) {
		acknowledgedNotifications.taskIds = uniqueTaskIds;
	}

	return {
		acknowledged: acknowledgedNotifications,
		toolsListChanged,
		promptsListChanged,
		resourcesListChanged,
		resourceSubscriptions,
		tasksRequested,
		taskIds: uniqueTaskIds,
		closeWhenTasksTerminal:
			tasksRequested &&
			uniqueTaskIds.length > 0 &&
			Object.keys(acknowledgedNotifications).every((key) => key === "taskIds"),
	};
}

function buildRequestMeta(
	params: Record<string, unknown>,
): Record<string, unknown> {
	const current = isRecord(params._meta) ? params._meta : {};
	return {
		...current,
		[PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
		[CLIENT_INFO_META_KEY]: isRecord(current[CLIENT_INFO_META_KEY])
			? current[CLIENT_INFO_META_KEY]
			: { name: "tedix-mcp-subscriptions", version: "1.0.0" },
		[CLIENT_CAPABILITIES_META_KEY]: isRecord(
			current[CLIENT_CAPABILITIES_META_KEY],
		)
			? current[CLIENT_CAPABILITIES_META_KEY]
			: { extensions: { "io.modelcontextprotocol/tasks": {} } },
	};
}

async function parseJsonResponse(
	response: Response,
): Promise<Record<string, unknown>> {
	try {
		return (await response.json()) as Record<string, unknown>;
	} catch {
		return {};
	}
}

export type SubscriptionRequest = {
	requestId: unknown;
	params: Record<string, unknown>;
	mcpUrl: string;
	authHeaders: Record<string, string>;
	corsOrigin: string;
	organizationId?: string | null;
};

/**
 * One ledger feed an `events/stream` request follows. `cursor` is the same
 * opaque position `events/poll` returns, so a stream resumes exactly where a
 * poll (or a previous stream) left off.
 */
export type EventStreamSubscription = {
	name: string;
	arguments: Record<string, string>;
	cursor: string | null;
};

export type EventStreamRequest = {
	requestId: unknown;
	subscriptions: EventStreamSubscription[];
	mcpUrl: string;
	authHeaders: Record<string, string>;
	corsOrigin: string;
};

export type McpSubscriptionPublishEvent = {
	organizationId?: string | null;
	method:
		| typeof TASK_NOTIFICATION_METHOD
		| typeof TOOLS_LIST_CHANGED_METHOD
		| typeof PROMPTS_LIST_CHANGED_METHOD
		| typeof RESOURCES_LIST_CHANGED_METHOD
		| typeof RESOURCE_UPDATED_METHOD;
	taskId?: string;
	state?: Record<string, unknown>;
	uri?: string;
	params?: Record<string, unknown>;
};

type ActiveSubscription = {
	id: string;
	input: SubscriptionRequest;
	filter: NormalizedNotificationFilter;
	requestMeta: Record<string, unknown>;
	controller: ReadableStreamDefaultController<Uint8Array>;
	latestTaskFingerprints: Map<string, string>;
	terminalTaskIds: Set<string>;
	keepaliveTimer?: ReturnType<typeof setInterval>;
	taskPollTimer?: ReturnType<typeof setInterval>;
	taskPollInFlight: boolean;
	closed: boolean;
};

function taskFingerprint(state: Record<string, unknown>): string {
	return JSON.stringify({
		status: state.status,
		statusMessage: state.statusMessage,
		lastUpdatedAt: state.lastUpdatedAt,
		result: state.result,
		error: state.error,
		inputRequests: state.inputRequests,
	});
}

/**
 * Tenancy gate for subscription fan-out. The subscription Durable Object is
 * sharded by `appId` (`subscription-publisher.ts`, `index.ts`), so a single
 * instance holds subscribers from every organization connected to a shared or
 * aggregate app. This comparison is therefore the only tenant boundary inside
 * the do, and it must fail closed.
 *
 * It previously read `if (event.organizationId && subscription.input.organizationId)`,
 * which skipped the check entirely whenever either side was null — and
 * `publishMcpInventoryListChanged` omitted the org, so every `*_list_changed`
 * publish was delivered cross-tenant. Treat a missing org as a distinct value
 * rather than a wildcard: an org-scoped subscriber never receives an unscoped
 * event, and an unscoped subscriber (anonymous caller on an app with no
 * organization boundary) never receives an org-scoped one.
 */
function subscriptionTenancyMatches(
	subscription: ActiveSubscription,
	event: McpSubscriptionPublishEvent,
): boolean {
	return (
		(event.organizationId ?? null) ===
		(subscription.input.organizationId ?? null)
	);
}

function taskMatchesSubscription(
	subscription: ActiveSubscription,
	event: McpSubscriptionPublishEvent,
): boolean {
	if (!subscription.filter.tasksRequested) return false;
	if (!subscriptionTenancyMatches(subscription, event)) return false;
	if (!event.taskId) return subscription.filter.taskIds.length === 0;
	return (
		subscription.filter.taskIds.length === 0 ||
		subscription.filter.taskIds.includes(event.taskId)
	);
}

function eventMatchesSubscription(
	subscription: ActiveSubscription,
	event: McpSubscriptionPublishEvent,
): boolean {
	if (!subscriptionTenancyMatches(subscription, event)) return false;
	switch (event.method) {
		case TASK_NOTIFICATION_METHOD:
			return taskMatchesSubscription(subscription, event);
		case TOOLS_LIST_CHANGED_METHOD:
			return subscription.filter.toolsListChanged;
		case PROMPTS_LIST_CHANGED_METHOD:
			return subscription.filter.promptsListChanged;
		case RESOURCES_LIST_CHANGED_METHOD:
			return subscription.filter.resourcesListChanged;
		case RESOURCE_UPDATED_METHOD:
			return (
				typeof event.uri === "string" &&
				subscription.filter.resourceSubscriptions.includes(event.uri)
			);
	}
}

type ActiveEventSubscription = EventStreamSubscription & {
	failures: number;
	failed: boolean;
};

type ActiveEventStream = {
	id: string;
	input: EventStreamRequest;
	subscriptions: ActiveEventSubscription[];
	controller: ReadableStreamDefaultController<Uint8Array>;
	keepaliveTimer?: ReturnType<typeof setInterval>;
	pollTimer?: ReturnType<typeof setInterval>;
	polling: boolean;
	closed: boolean;
};

export class McpSubscriptionDurableObject {
	readonly state: DurableObjectState;
	env: CloudflareEnv;
	#subscriptions = new Map<string, ActiveSubscription>();
	#eventStreams = new Map<string, ActiveEventStream>();
	#wallet: BillingWallet | undefined;
	#pollEvent: typeof pollEvent;

	constructor(
		state: DurableObjectState,
		env: CloudflareEnv,
		dependencies: { pollEvent?: typeof pollEvent } = {},
	) {
		this.state = state;
		this.env = env;
		this.#pollEvent = dependencies.pollEvent ?? pollEvent;
	}

	async fetch(request: Request): Promise<Response> {
		// App notifications fan out to live streams without querying the core store.
		if (
			request.method === "POST" &&
			new URL(request.url).pathname === "/publish"
		)
			return this.handlePublish(request);
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withCoreStore(
			this.env,
			() => this.fetchInner(request),
			(promise) => this.state.waitUntil(promise),
		);
	}

	private async fetchInner(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}

		const url = new URL(request.url);
		if (url.pathname.startsWith("/tool-counts/")) {
			return handleToolCallCounts(request, this.state.storage);
		}
		if (url.pathname.startsWith("/wallet/")) {
			return this.#billingWallet().handle(request);
		}
		if (url.pathname === "/events/stream") {
			let input: EventStreamRequest;
			try {
				input = (await request.json()) as EventStreamRequest;
			} catch {
				return new Response("Bad Request", { status: 400 });
			}
			return this.openEventStream(input, request.signal);
		}
		if (url.pathname.startsWith("/events/")) {
			try {
				const input = await request.json();
				const events = new InteractionEventSubscriptions(
					this.state.storage,
					this.env,
				);
				const result =
					url.pathname === "/events/subscribe"
						? await events.subscribe(
								input as Parameters<typeof events.subscribe>[0],
							)
						: url.pathname === "/events/unsubscribe"
							? await events.unsubscribe(
									input as Parameters<typeof events.unsubscribe>[0],
								)
							: url.pathname === "/events/publish"
								? {
										accepted: await events.publish(
											input as Parameters<typeof events.publish>[0],
										),
									}
								: null;
				return Response.json(
					result ?? {
						error: { code: -32601, message: "Unknown events route" },
					},
				);
			} catch (error) {
				return Response.json({ error: eventErrorPayload(error) });
			}
		}
		let input: SubscriptionRequest;
		try {
			input = (await request.json()) as SubscriptionRequest;
		} catch {
			return new Response("Bad Request", { status: 400 });
		}

		return this.openSubscription(input, request.signal);
	}

	/** One wallet per object, so its pool snapshot cache survives between runs. */
	#billingWallet(): BillingWallet {
		this.#wallet ??= new BillingWallet(this.state.storage, this.env);
		return this.#wallet;
	}

	async alarm(): Promise<void> {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		await withCoreStore(
			this.env,
			() => this.alarmInner(),
			(promise) => this.state.waitUntil(promise),
		);
	}

	private async alarmInner(): Promise<void> {
		// Wallet objects (`wallet:v1:<org>`) never hold subscriptions.
		if (BillingWallet.isWallet(this.state.storage))
			return this.#billingWallet().alarm();
		await new InteractionEventSubscriptions(
			this.state.storage,
			this.env,
		).alarm();
	}

	private async handlePublish(request: Request): Promise<Response> {
		let event: McpSubscriptionPublishEvent;
		try {
			event = (await request.json()) as McpSubscriptionPublishEvent;
		} catch {
			return new Response(JSON.stringify({ ok: false, error: "Bad Request" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			});
		}
		const delivered = await this.publishEvent(event);
		return new Response(JSON.stringify({ ok: true, delivered }), {
			headers: { "Content-Type": "application/json" },
		});
	}

	private cleanup(subscription: ActiveSubscription): void {
		if (subscription.closed) return;
		subscription.closed = true;
		if (subscription.keepaliveTimer) clearInterval(subscription.keepaliveTimer);
		if (subscription.taskPollTimer) clearInterval(subscription.taskPollTimer);
		this.#subscriptions.delete(subscription.id);
	}

	private safeEnqueue(
		subscription: ActiveSubscription,
		chunk: Uint8Array,
	): void {
		if (subscription.closed) return;
		try {
			subscription.controller.enqueue(chunk);
		} catch {
			this.cleanup(subscription);
		}
	}

	private closeGracefully(subscription: ActiveSubscription): void {
		if (subscription.closed) return;
		this.safeEnqueue(
			subscription,
			sseJson({
				jsonrpc: "2.0",
				id: subscription.input.requestId,
				result: {
					resultType: "complete",
					_meta: subscriptionIdMeta(subscription.input.requestId),
				},
			}),
		);
		this.cleanup(subscription);
		subscription.controller.close();
	}

	private async emitTaskState(
		subscription: ActiveSubscription,
		state: Record<string, unknown>,
	): Promise<boolean> {
		const taskId = typeof state.taskId === "string" ? state.taskId : undefined;
		if (!taskId) return false;
		const fingerprint = taskFingerprint(state);
		if (subscription.latestTaskFingerprints.get(taskId) === fingerprint) {
			return false;
		}
		subscription.latestTaskFingerprints.set(taskId, fingerprint);
		this.safeEnqueue(
			subscription,
			sseJson({
				jsonrpc: "2.0",
				method: TASK_NOTIFICATION_METHOD,
				params: {
					_meta: subscriptionIdMeta(subscription.input.requestId),
					...state,
				},
			}),
		);
		if (TERMINAL_TASK_STATUSES.has(String(state.status))) {
			subscription.terminalTaskIds.add(taskId);
		}
		if (
			subscription.filter.closeWhenTasksTerminal &&
			subscription.terminalTaskIds.size === subscription.filter.taskIds.length
		) {
			this.closeGracefully(subscription);
		}
		return true;
	}

	private async publishEvent(
		event: McpSubscriptionPublishEvent,
	): Promise<number> {
		let delivered = 0;
		for (const subscription of [...this.#subscriptions.values()]) {
			if (
				subscription.closed ||
				!eventMatchesSubscription(subscription, event)
			) {
				continue;
			}
			if (event.method === TASK_NOTIFICATION_METHOD) {
				let state: Record<string, unknown> | null = null;
				try {
					state = isCompleteTaskNotificationState(event.state)
						? event.state
						: event.taskId
							? await this.fetchTaskState(
									subscription.input,
									subscription.requestMeta,
									event.taskId,
								)
							: null;
				} catch (error) {
					log.warn("MCP subscription task publish fetch failed", {
						event: "mcp.subscription.task_publish_fetch_failed",
						taskId: event.taskId,
						outcome: "unavailable",
						error: contentFreeMcpException(error),
					});
					continue;
				}
				if (state && (await this.emitTaskState(subscription, state)))
					delivered++;
				continue;
			}

			const forwarded = isRecord(event.params) ? event.params : {};
			const params = {
				...forwarded,
				_meta: {
					...(isRecord(forwarded._meta) ? forwarded._meta : {}),
					...subscriptionIdMeta(subscription.input.requestId),
				},
				...(event.method === RESOURCE_UPDATED_METHOD && event.uri
					? { uri: event.uri }
					: {}),
			};
			this.safeEnqueue(
				subscription,
				sseJson({ jsonrpc: "2.0", method: event.method, params }),
			);
			delivered++;
		}
		return delivered;
	}

	private openSubscription(
		input: SubscriptionRequest,
		signal: AbortSignal,
	): Response {
		const filter = normalizeNotificationFilter(input.params);
		const requestMeta = buildRequestMeta(input.params);
		const id = crypto.randomUUID();

		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				const subscription: ActiveSubscription = {
					id,
					input,
					filter,
					requestMeta,
					controller,
					latestTaskFingerprints: new Map(),
					terminalTaskIds: new Set(),
					taskPollInFlight: false,
					closed: false,
				};
				this.#subscriptions.set(id, subscription);

				this.safeEnqueue(
					subscription,
					sseJson({
						jsonrpc: "2.0",
						method: ACK_NOTIFICATION_METHOD,
						params: {
							_meta: subscriptionIdMeta(input.requestId),
							notifications: filter.acknowledged,
						},
					}),
				);

				const pollTasks = async () => {
					if (
						subscription.closed ||
						!filter.tasksRequested ||
						filter.taskIds.length === 0
					) {
						return;
					}
					if (subscription.taskPollInFlight) return;
					subscription.taskPollInFlight = true;
					try {
						for (const taskId of filter.taskIds) {
							if (subscription.closed) return;
							if (subscription.terminalTaskIds.has(taskId)) continue;
							try {
								const state = await this.fetchTaskState(
									input,
									requestMeta,
									taskId,
								);
								if (state) await this.emitTaskState(subscription, state);
							} catch (error) {
								log.warn("MCP subscription task poll failed", {
									event: "mcp.subscription.task_poll_failed",
									taskId,
									outcome: "unavailable",
									error: contentFreeMcpException(error),
								});
							}
						}
					} finally {
						subscription.taskPollInFlight = false;
					}
				};

				subscription.keepaliveTimer = setInterval(
					() => this.safeEnqueue(subscription, sseComment()),
					KEEPALIVE_INTERVAL_MS,
				);
				if (filter.tasksRequested && filter.taskIds.length > 0) {
					void pollTasks();
					subscription.taskPollTimer = setInterval(
						() => void pollTasks(),
						DEFAULT_TASK_POLL_INTERVAL_MS,
					);
				}
				signal.addEventListener("abort", () => this.cleanup(subscription), {
					once: true,
				});
			},
			cancel: () => {
				const subscription = this.#subscriptions.get(id);
				if (subscription) this.cleanup(subscription);
			},
		});

		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache, no-transform",
				"X-Accel-Buffering": "no",
				// Caller-resolved origin value; policy is decided upstream, not here.
				"Access-Control-Allow-Origin": input.corsOrigin,
			},
		});
	}

	private async fetchTaskState(
		input: SubscriptionRequest,
		requestMeta: Record<string, unknown>,
		taskId: string,
	): Promise<Record<string, unknown> | null> {
		const response = await fetch(input.mcpUrl, {
			method: "POST",
			signal: AbortSignal.timeout(TASK_FETCH_TIMEOUT_MS),
			headers: {
				...input.authHeaders,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
				"Mcp-Method": "tasks/get",
				"Mcp-Name": taskId,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: crypto.randomUUID(),
				method: "tasks/get",
				params: { taskId, _meta: requestMeta },
			}),
		});
		const payload = await parseJsonResponse(response);
		if (isCompleteTaskNotificationState(payload.result)) return payload.result;
		if (isRecord(payload.error)) {
			return {
				taskId,
				status: "failed",
				createdAt: new Date().toISOString(),
				lastUpdatedAt: new Date().toISOString(),
				ttlMs: null,
				error: payload.error,
			};
		}
		return null;
	}

	/**
	 * `events/stream` push delivery: one SSE response carrying a
	 * `notifications/events` frame per ledger page. The object polls the same
	 * feeds `events/poll` reads — `pollEvent` revalidates the caller's bearer,
	 * consent and scopes on every tick, so a revoked grant stops delivery —
	 * and pushes each page down the open response instead of waiting for the
	 * client to ask again. A null cursor starts from the current head; a cursor
	 * from `events/poll` resumes exactly after the last delivered event.
	 */
	private openEventStream(
		input: EventStreamRequest,
		signal: AbortSignal,
	): Response {
		const id = crypto.randomUUID();
		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				const active: ActiveEventStream = {
					id,
					input,
					subscriptions: input.subscriptions.map((subscription) => ({
						...subscription,
						failures: 0,
						failed: false,
					})),
					controller,
					polling: false,
					closed: false,
				};
				this.#eventStreams.set(id, active);
				this.enqueueEventStream(
					active,
					sseJson({
						jsonrpc: "2.0",
						method: ACK_NOTIFICATION_METHOD,
						params: {
							_meta: subscriptionIdMeta(input.requestId),
							notifications: {
								events: input.subscriptions.map((subscription) => ({
									name: subscription.name,
									arguments: subscription.arguments,
									cursor: subscription.cursor,
								})),
							},
						},
					}),
				);
				void this.pollEventStream(active);
				active.pollTimer = setInterval(
					() => void this.pollEventStream(active),
					EVENT_STREAM_POLL_INTERVAL_MS,
				);
				active.keepaliveTimer = setInterval(
					() => this.enqueueEventStream(active, sseComment()),
					KEEPALIVE_INTERVAL_MS,
				);
				signal.addEventListener(
					"abort",
					() => this.cleanupEventStream(active),
					{ once: true },
				);
			},
			cancel: () => {
				const active = this.#eventStreams.get(id);
				if (active) this.cleanupEventStream(active);
			},
		});

		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache, no-transform",
				"X-Accel-Buffering": "no",
				// Caller-resolved origin value; policy is decided upstream, not here.
				"Access-Control-Allow-Origin": input.corsOrigin,
			},
		});
	}

	private enqueueEventStream(
		active: ActiveEventStream,
		chunk: Uint8Array,
	): void {
		if (active.closed) return;
		try {
			active.controller.enqueue(chunk);
		} catch {
			this.cleanupEventStream(active);
		}
	}

	private cleanupEventStream(active: ActiveEventStream): void {
		if (active.closed) return;
		active.closed = true;
		if (active.keepaliveTimer) clearInterval(active.keepaliveTimer);
		if (active.pollTimer) clearInterval(active.pollTimer);
		this.#eventStreams.delete(active.id);
	}

	private closeEventStreamGracefully(active: ActiveEventStream): void {
		if (active.closed) return;
		this.enqueueEventStream(
			active,
			sseJson({
				jsonrpc: "2.0",
				id: active.input.requestId,
				result: {
					resultType: "complete",
					_meta: subscriptionIdMeta(active.input.requestId),
				},
			}),
		);
		this.cleanupEventStream(active);
		active.controller.close();
	}

	private async pollEventStream(active: ActiveEventStream): Promise<void> {
		if (active.closed || active.polling) return;
		active.polling = true;
		try {
			const caller = {
				authorization:
					active.input.authHeaders.authorization ??
					active.input.authHeaders.Authorization ??
					"",
				mcpUrl: active.input.mcpUrl,
			};
			for (const subscription of active.subscriptions) {
				if (active.closed) return;
				if (subscription.failed) continue;
				try {
					for (let page = 0; page < EVENT_STREAM_MAX_PAGES_PER_TICK; page++) {
						const result = await this.#pollEvent(this.env, caller, {
							name: subscription.name,
							arguments: subscription.arguments,
							cursor: subscription.cursor,
						});
						subscription.cursor = result.cursor;
						subscription.failures = 0;
						if (result.events.length > 0) {
							this.enqueueEventStream(
								active,
								sseJson({
									jsonrpc: "2.0",
									method: EVENTS_NOTIFICATION_METHOD,
									params: {
										_meta: subscriptionIdMeta(active.input.requestId),
										subscription: {
											name: subscription.name,
											arguments: subscription.arguments,
										},
										events: result.events,
										cursor: result.cursor,
										hasMore: result.hasMore,
									},
								}),
							);
						}
						if (active.closed || !result.hasMore) break;
					}
				} catch (error) {
					subscription.failures += 1;
					log.warn("MCP event stream poll failed", {
						event: "mcp.subscription.event_poll_failed",
						outcome: "unavailable",
						error: contentFreeMcpException(error),
					});
					if (subscription.failures >= EVENT_STREAM_MAX_FAILURES)
						subscription.failed = true;
				}
			}
			if (
				active.subscriptions.length === 0 ||
				active.subscriptions.every((subscription) => subscription.failed)
			)
				this.closeEventStreamGracefully(active);
		} finally {
			active.polling = false;
		}
	}
}
