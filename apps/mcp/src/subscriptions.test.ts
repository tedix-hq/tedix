import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { McpSubscriptionDurableObject } from "./subscription-durable-object";

async function readSseMessage(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	bufferState: { buffer: string },
): Promise<Record<string, unknown>> {
	const decoder = new TextDecoder();
	for (let i = 0; i < 10; i++) {
		const boundary = bufferState.buffer.indexOf("\n\n");
		if (boundary >= 0) {
			const frame = bufferState.buffer.slice(0, boundary);
			bufferState.buffer = bufferState.buffer.slice(boundary + 2);
			const data = frame
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (data) return JSON.parse(data) as Record<string, unknown>;
		}
		const { value, done } = await reader.read();
		if (done) break;
		bufferState.buffer += decoder.decode(value, { stream: true });
	}
	throw new Error(`no SSE message received: ${bufferState.buffer}`);
}

function makeSubscriptionRequest(body: Record<string, unknown>): Request {
	return new Request("https://mcp-subscriptions.internal/listen", {
		method: "POST",
		body: JSON.stringify({
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			authHeaders: {},
			corsOrigin: "https://client.example",
			organizationId: "org-1",
			...body,
		}),
	});
}

describe("McpSubscriptionDurableObject — cross-tenant fan-out", () => {
	// The subscription do is sharded by appId, so one instance holds subscribers
	// from every organization connected to a shared or aggregate app. The org
	// comparison is therefore the only tenant boundary inside it. It used to read
	// `if (event.organizationId && subscription.input.organizationId)`, skipping
	// the check whenever either side was null — and `publishMcpInventoryListChanged`
	// omitted the org entirely, so every `*_list_changed` publish was delivered to
	// every tenant on the app.
	it("does not deliver an org-less event to an org-scoped subscriber", async () => {
		const durableObject = new McpSubscriptionDurableObject(
			{} as DurableObjectState,
			{} as CloudflareEnv,
		);
		const response = await durableObject.fetch(
			makeSubscriptionRequest({
				requestId: "sub-tenant-a",
				organizationId: "org-a",
				params: { notifications: { toolsListChanged: true } },
			}),
		);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing response body");
		const buffer = { buffer: "" };
		try {
			await readSseMessage(reader, buffer); // ack
			const publish = await durableObject.fetch(
				new Request("https://mcp-subscriptions.internal/publish", {
					method: "POST",
					body: JSON.stringify({
						// No organizationId — the exact shape the inventory publisher sent.
						method: "notifications/tools/list_changed",
					}),
				}),
			);
			expect(await publish.json()).toMatchObject({ ok: true, delivered: 0 });
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	});

	it("does not deliver one tenant's event to another tenant's subscriber", async () => {
		const durableObject = new McpSubscriptionDurableObject(
			{} as DurableObjectState,
			{} as CloudflareEnv,
		);
		const response = await durableObject.fetch(
			makeSubscriptionRequest({
				requestId: "sub-tenant-a",
				organizationId: "org-a",
				params: { notifications: { toolsListChanged: true } },
			}),
		);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing response body");
		const buffer = { buffer: "" };
		try {
			await readSseMessage(reader, buffer); // ack
			const publish = await durableObject.fetch(
				new Request("https://mcp-subscriptions.internal/publish", {
					method: "POST",
					body: JSON.stringify({
						organizationId: "org-b",
						method: "notifications/tools/list_changed",
					}),
				}),
			);
			expect(await publish.json()).toMatchObject({ ok: true, delivered: 0 });
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	});
});

it("streams an event page and passes its cursor to the next poll", async () => {
	const env = {} as CloudflareEnv;
	const feed = {
		name: "work.item.created",
		arguments: { organization_id: "org-1" },
		cursor: "previous-page",
	};
	const event = {
		eventId: "event-1",
		name: feed.name,
		timestamp: "2026-01-01T00:00:00.000Z",
		data: {},
	};
	const pollEvent = vi
		.fn()
		.mockResolvedValueOnce({
			events: [event],
			cursor: "event-page",
			hasMore: true,
		})
		.mockResolvedValue({
			events: [],
			cursor: "event-page",
			hasMore: false,
		});
	const durableObject = new McpSubscriptionDurableObject(
		{} as DurableObjectState,
		env,
		{ pollEvent },
	);
	const mcpUrl = "https://mcp.example/mcp";
	const authorization = "Bearer test";
	const response = await durableObject.fetch(
		new Request("https://mcp-subscriptions.internal/events/stream", {
			method: "POST",
			body: JSON.stringify({
				requestId: "event-stream",
				subscriptions: [feed],
				mcpUrl,
				authHeaders: { Authorization: authorization },
				corsOrigin: "https://client.example",
			}),
		}),
	);
	const reader = response.body?.getReader();
	if (!reader) throw new Error("missing body");
	const buffer = { buffer: "" };
	try {
		await readSseMessage(reader, buffer); // ack
		expect(await readSseMessage(reader, buffer)).toMatchObject({
			method: "notifications/events",
			params: { events: [event], cursor: "event-page" },
		});
		expect(pollEvent.mock.calls).toEqual([
			[env, { authorization, mcpUrl }, feed],
			[env, { authorization, mcpUrl }, { ...feed, cursor: "event-page" }],
		]);
	} finally {
		await reader.cancel();
	}
});

describe("McpSubscriptionDurableObject — task publish isolation", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("delivers to later subscriptions when one task-state fetch fails", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const signals: Array<AbortSignal | null | undefined> = [];
		let healthyCalls = 0;
		const taskState = (
			status: string,
			extra: Record<string, unknown> = {},
		) => ({
			taskId: "task-1",
			status,
			createdAt: "2026-01-01T00:00:00.000Z",
			lastUpdatedAt:
				"2026-01-01T00:00:0" + (status === "working" ? "1" : "2") + "Z",
			ttlMs: null,
			...extra,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				signals.push(init?.signal);
				if (url.includes("broken")) throw new Error("boom");
				healthyCalls++;
				return Response.json({
					jsonrpc: "2.0",
					id: "x",
					result:
						healthyCalls === 1
							? taskState("working")
							: taskState("completed", { result: { ok: true } }),
				});
			}),
		);
		const durableObject = new McpSubscriptionDurableObject(
			{} as DurableObjectState,
			{} as CloudflareEnv,
		);
		const open = (requestId: string, host: string) =>
			durableObject.fetch(
				makeSubscriptionRequest({
					requestId,
					mcpUrl: `https://${host}.example/mcp`,
					params: { notifications: { taskIds: ["task-1"] } },
				}),
			);
		const broken = await open("sub-broken", "broken");
		const healthy = await open("sub-healthy", "healthy");
		const brokenReader = broken.body?.getReader();
		const healthyReader = healthy.body?.getReader();
		if (!brokenReader || !healthyReader) throw new Error("missing body");
		const buffer = { buffer: "" };
		try {
			await readSseMessage(healthyReader, buffer); // ack
			await readSseMessage(healthyReader, buffer); // initial poll: working
			const publish = await durableObject.fetch(
				new Request("https://mcp-subscriptions.internal/publish", {
					method: "POST",
					body: JSON.stringify({
						organizationId: "org-1",
						method: "notifications/tasks",
						taskId: "task-1",
					}),
				}),
			);
			expect(await publish.json()).toMatchObject({ ok: true, delivered: 1 });
			expect(await readSseMessage(healthyReader, buffer)).toMatchObject({
				method: "notifications/tasks",
				params: { taskId: "task-1", status: "completed" },
			});
			expect(
				warn.mock.calls.some((call) =>
					JSON.stringify(call[0]).includes(
						"mcp.subscription.task_publish_fetch_failed",
					),
				),
			).toBe(true);
			expect(signals.length).toBeGreaterThan(0);
			expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(
				true,
			);
		} finally {
			warn.mockRestore();
			await brokenReader.cancel().catch(() => undefined);
			await healthyReader.cancel().catch(() => undefined);
		}
	});
});

describe("McpSubscriptionDurableObject — task polling", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const taskResponse = (taskId: string, status: string) =>
		Response.json({
			jsonrpc: "2.0",
			id: "x",
			result: {
				taskId,
				status,
				createdAt: "2026-01-01T00:00:00.000Z",
				lastUpdatedAt: "2026-01-01T00:00:01Z",
				ttlMs: null,
				...(status === "completed" ? { result: { ok: true } } : {}),
			},
		});

	const openPolling = async (taskIds: string[]) => {
		const durableObject = new McpSubscriptionDurableObject(
			{} as DurableObjectState,
			{} as CloudflareEnv,
		);
		const response = await durableObject.fetch(
			makeSubscriptionRequest({
				requestId: "sub-poll",
				params: { notifications: { taskIds } },
			}),
		);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing response body");
		return reader;
	};

	it("starts no new poll round while the previous one is still in flight", async () => {
		vi.useFakeTimers();
		let calls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(() => {
				calls++;
				return new Promise<Response>(() => {});
			}),
		);
		const reader = await openPolling(["task-1"]);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(calls).toBe(1);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(calls).toBe(1);
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	});

	it("does not fetch a task again once it is terminal", async () => {
		vi.useFakeTimers();
		const fetched: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					params?: { taskId?: string };
				};
				const taskId = body.params?.taskId ?? "unknown";
				fetched.push(taskId);
				return taskResponse(
					taskId,
					taskId === "task-done" ? "completed" : "working",
				);
			}),
		);
		const reader = await openPolling(["task-done", "task-live"]);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(fetched).toEqual(["task-done", "task-live"]);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(fetched.filter((id) => id === "task-done")).toHaveLength(1);
			expect(fetched.filter((id) => id === "task-live").length).toBeGreaterThan(
				1,
			);
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	});
});
