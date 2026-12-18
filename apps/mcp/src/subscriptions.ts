import { isRecord } from "@tedix/api-contract/utils/is-record";
import { contentFreeMcpException, createMcpLogger } from "./log";
import {
	ACK_NOTIFICATION_METHOD,
	MODERN_PROTOCOL_VERSION,
	RESOURCE_UPDATED_METHOD,
	TASK_NOTIFICATION_METHOD,
	TERMINAL_TASK_STATUSES,
	buildRequestMeta,
	eventMatchesSubscription,
	isCompleteTaskNotificationState,
	normalizeNotificationFilter,
	parseJsonResponse,
	sseComment,
	sseJson,
	subscriptionIdMeta,
	taskFingerprint,
	type McpSubscriptionPublishEvent,
	type NormalizedNotificationFilter,
	type SubscriptionRequest,
} from "./subscription-matching";

const log = createMcpLogger("mcp.subscription.poller");

const DEFAULT_TASK_POLL_INTERVAL_MS = 2_500;
const KEEPALIVE_INTERVAL_MS = 15_000;
const TASK_FETCH_TIMEOUT_MS = 10_000;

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

export class NotificationSubscriptions {
	#subscriptions = new Map<string, ActiveSubscription>();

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

	async publish(event: McpSubscriptionPublishEvent): Promise<number> {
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

	open(input: SubscriptionRequest, signal: AbortSignal): Response {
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
}
