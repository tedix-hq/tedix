import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Mock the store leaf so task-link tests capture the routing-row write and
// tasks/* tests control the routing snapshot — same pattern as
// os-gadget-task.test.ts.
const store = {
	createGenericTask: vi.fn(),
	readGenericTaskInputSnapshot: vi.fn(),
};
vi.mock("./generic-task-store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./generic-task-store")>();
	return {
		...actual,
		createGenericTask: (...args: unknown[]) => store.createGenericTask(...args),
		readGenericTaskInputSnapshot: (...args: unknown[]) =>
			store.readGenericTaskInputSnapshot(...args),
	};
});

import type { ToolConfig } from "@tedix/api-contract/schemas/tools";
import { createMcpServer } from "@tedix/mcp-shared/server";
import type { McpTaskState } from "@tedix/mcp-shared/tasks";
import { mountMcp } from "@tedix/mcp-shared/transport";
import {
	buildAggregateTaskHandlers,
	hasAggregateTaskCapableTool,
} from "./aggregate-task-handlers";
import { type ToolExecutionContext, ToolHandler } from "./handler";
import { resetUpstreamEraCache } from "./upstream-mcp-client";
import {
	isUpstreamTaskId,
	readUpstreamCreateTaskResult,
} from "./upstream-task";

// End-to-end: the gateway's MCP transport and aggregate tasks/* surface
// against one in-process task-capable upstream served by the same mountMcp
// transport first-party Tedix services use.
const UPSTREAM_URL = "https://upstream.example.com/mcp";
const UPSTREAM_TASK_ID = "up-task-9";
const GATEWAY_TASK_ID = "upstream-00000000-0000-4000-8000-000000000000";

const ENV = {
	ENVIRONMENT: "test",
	API_SERVICE: {
		fetch: async () => Response.json({ json: { gateway: null } }),
	},
} as unknown as CloudflareEnv;

type Exchange = {
	method: string;
	rpc: string | undefined;
	params: Record<string, unknown> | undefined;
	status: number;
};

function mcpToolConfig(): ToolConfig {
	return {
		transport: "mcp",
		mcpServerUrl: UPSTREAM_URL,
		mcpToolName: "export",
		auth: { type: "header", header: "X-Upstream-Key", value: "k_1" },
	} as unknown as ToolConfig;
}

function upstreamCtx(
	overrides: Partial<ToolExecutionContext<ToolConfig>> = {},
): ToolExecutionContext<ToolConfig> {
	return {
		appId: "app_1",
		app: {
			id: "app_1",
			slug: "external-app",
			name: "External App",
			organizationId: "org_1",
		} as ToolExecutionContext["app"],
		appCapabilities: {},
		env: ENV,
		config: mcpToolConfig(),
		toolId: "export_report",
		requestId: "req_1",
		callerIdentity: {
			authType: "user",
			userId: "user_1",
			organizationId: "org_1",
		},
		clientSupportsTasks: true,
		...overrides,
	};
}

/**
 * Route the Worker's global fetch into one task-capable modern upstream.
 * `tools/call` is answered with a raw CreateTaskResult; `server/discover`
 * and `tasks/*` go through mountMcp exactly like a first-party Tedix mount.
 */
function serveTaskUpstream(options: {
	createResult?: Record<string, unknown>;
	taskState?: Record<string, unknown>;
}) {
	const exchanges: Exchange[] = [];
	const taskHandlers = {
		get: vi.fn(
			async () => (options.taskState ?? {}) as unknown as McpTaskState,
		),
		update: vi.fn(async () => undefined),
		cancel: vi.fn(async () => undefined),
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe(UPSTREAM_URL);
			expect(request.headers.get("X-Upstream-Key")).toBe("k_1");
			const body =
				request.method === "POST"
					? ((await request.clone().json()) as {
							id?: unknown;
							method?: string;
							params?: Record<string, unknown>;
						})
					: undefined;
			let response: Response;
			if (body?.method === "tools/call") {
				response = Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: options.createResult ?? {},
				});
			} else {
				const server = createMcpServer({ name: "up", version: "1" });
				response = await mountMcp(server, request, {
					route: null,
					discover: {
						serverInfo: { name: "up", version: "1" },
						capabilities: { tools: {} },
					},
					taskHandlers,
				});
			}
			exchanges.push({
				method: request.method,
				rpc: body?.method,
				params: body?.params,
				status: response.status,
			});
			return response;
		}),
	);
	return { exchanges, taskHandlers };
}

function aggregateHandlers(
	overrides: Partial<Parameters<typeof buildAggregateTaskHandlers>[0]> = {},
) {
	return buildAggregateTaskHandlers({
		env: ENV,
		appId: "app_1",
		organizationId: "org_1",
		callerIdentity: {
			authType: "user",
			userId: "user_1",
			organizationId: "org_1",
		},
		tools: [
			{
				toolId: "export_report",
				config: mcpToolConfig() as unknown as Record<string, unknown>,
			},
		],
		...overrides,
	});
}

function staticAuthSnapshot() {
	store.readGenericTaskInputSnapshot.mockResolvedValue({
		upstream: {
			url: UPSTREAM_URL,
			upstreamTaskId: UPSTREAM_TASK_ID,
			toolId: "export_report",
			authKind: "static",
		},
	});
}

beforeEach(() => {
	vi.unstubAllGlobals();
	resetUpstreamEraCache();
	store.createGenericTask.mockReset().mockResolvedValue("row_1");
	store.readGenericTaskInputSnapshot.mockReset();
});

describe("readUpstreamCreateTaskResult", () => {
	it("detects the spec envelope and the Tedix dialect", () => {
		expect(
			readUpstreamCreateTaskResult({
				task: {
					taskId: "t-1",
					status: "working",
					ttl: null,
					pollInterval: 1500,
				},
			}),
		).toEqual({
			taskId: "t-1",
			status: "working",
			createdAt: undefined,
			lastUpdatedAt: undefined,
			ttlMs: null,
			pollIntervalMs: 1500,
			statusMessage: undefined,
		});
		expect(
			readUpstreamCreateTaskResult({
				resultType: "task",
				taskId: "t-2",
				status: "input_required",
				ttlMs: 60_000,
			}),
		)?.toMatchObject({
			taskId: "t-2",
			status: "input_required",
			ttlMs: 60_000,
		});
	});

	it("returns null for a synchronous result", () => {
		expect(
			readUpstreamCreateTaskResult({
				content: [{ type: "text", text: "ok" }],
			}),
		).toBeNull();
		expect(
			readUpstreamCreateTaskResult({ task: { status: "working" } }),
		).toBeNull();
	});
});

describe("upstream CreateTaskResult pass-through (mcp transport)", () => {
	it("mints a gateway task id and persists the routing row", async () => {
		const { exchanges } = serveTaskUpstream({
			// Spec CreateTaskResult on the 2026-07-28 wire: a `complete` result
			// carrying the task record (resultType is stripped by decode).
			createResult: {
				resultType: "complete",
				content: [],
				task: {
					taskId: UPSTREAM_TASK_ID,
					status: "working",
					ttl: null,
					createdAt: "2026-08-15T00:00:00Z",
					lastUpdatedAt: "2026-08-15T00:00:00Z",
					pollInterval: 1500,
				},
			},
		});

		const result = await new ToolHandler().execute({}, upstreamCtx());

		expect(result.status).toBe(200);
		expect(result.upstreamTask?.taskId).toMatch(/^upstream-/);
		expect(result.upstreamTask?.taskId).not.toBe(UPSTREAM_TASK_ID);
		expect(result.upstreamTask).toMatchObject({
			status: "working",
			createdAt: "2026-08-15T00:00:00Z",
			ttlMs: null,
			pollIntervalMs: 1500,
		});
		expect(result.data).toEqual({
			task: {
				id: result.upstreamTask?.taskId,
				status: "working",
				pollWith: "tasks/get",
			},
		});
		// The caller opted into Tasks, so the create advertises the extension
		// upstream and the proxy sees the task record on the modern era.
		expect(exchanges.map((exchange) => exchange.rpc)).toEqual([
			"server/discover",
			"tools/call",
		]);

		expect(store.createGenericTask).toHaveBeenCalledOnce();
		const row = store.createGenericTask.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(row).toMatchObject({
			taskId: result.upstreamTask?.taskId,
			orgId: "org_1",
			appId: "app_1",
			toolName: "export_report",
			caller: {
				authType: "user",
				userId: "user_1",
				organizationId: "org_1",
			},
		});
		expect(row.inputArgs).toMatchObject({
			upstream: {
				url: UPSTREAM_URL,
				upstreamTaskId: UPSTREAM_TASK_ID,
				toolId: "export_report",
				authKind: "static",
			},
		});
	});

	it("keeps the upstream task record as data when the caller did not opt in", async () => {
		serveTaskUpstream({
			createResult: {
				resultType: "complete",
				content: [],
				task: {
					taskId: UPSTREAM_TASK_ID,
					status: "working",
					ttl: null,
					createdAt: "2026-08-15T00:00:00Z",
					lastUpdatedAt: "2026-08-15T00:00:00Z",
				},
			},
		});

		const result = await new ToolHandler().execute(
			{},
			upstreamCtx({ clientSupportsTasks: false }),
		);

		expect(result.status).toBe(200);
		expect(result.upstreamTask).toBeUndefined();
		expect(store.createGenericTask).not.toHaveBeenCalled();
	});
});

describe("aggregate tasks/* — upstream routing", () => {
	it("loads the owning definition per call and refuses a removed tool before contacting upstream", async () => {
		staticAuthSnapshot();
		const { taskHandlers } = serveTaskUpstream({});
		const resolveTool = vi.fn(async () => ({
			toolId: "export_report",
			config: mcpToolConfig() as unknown as Record<string, unknown>,
		}));
		const handlers = aggregateHandlers({ tools: [], resolveTool });
		await handlers.get({ taskId: GATEWAY_TASK_ID });
		await handlers.update({
			taskId: GATEWAY_TASK_ID,
			inputResponses: { answer: "yes" },
		});
		await handlers.cancel({ taskId: GATEWAY_TASK_ID });
		expect(resolveTool.mock.calls).toEqual([
			["export_report"],
			["export_report"],
			["export_report"],
		]);
		const removed = aggregateHandlers({
			tools: [],
			resolveTool: async () => undefined,
		});
		await expect(
			removed.get({ taskId: GATEWAY_TASK_ID }),
		).rejects.toMatchObject({ message: "Task not found" });
		expect(taskHandlers.get).toHaveBeenCalledTimes(1);
	});

	it("proxies tasks/get with the upstream id and maps dialects", async () => {
		staticAuthSnapshot();
		const { taskHandlers } = serveTaskUpstream({
			taskState: {
				taskId: UPSTREAM_TASK_ID,
				status: "working",
				statusMessage: "rendering",
				createdAt: "2026-08-15T00:00:00Z",
				lastUpdatedAt: "2026-08-15T00:01:00Z",
				ttlMs: null,
				pollIntervalMs: 1200,
			},
		});

		const state = await aggregateHandlers().get({ taskId: GATEWAY_TASK_ID });

		expect(taskHandlers.get).toHaveBeenCalledWith({
			taskId: UPSTREAM_TASK_ID,
		});
		expect(state).toMatchObject({
			taskId: GATEWAY_TASK_ID,
			status: "working",
			statusMessage: "rendering",
			pollIntervalMs: 1200,
		});
		// The caller's access is re-checked before any upstream traffic: org and
		// subject boundary come off the routing row.
		expect(store.readGenericTaskInputSnapshot).toHaveBeenCalledWith(
			ENV,
			GATEWAY_TASK_ID,
			"org_1",
			{ preferReplica: true, subjectUserId: "user_1" },
		);
	});

	it("inlines a completed upstream result under the gateway id", async () => {
		staticAuthSnapshot();
		serveTaskUpstream({
			taskState: {
				taskId: UPSTREAM_TASK_ID,
				status: "completed",
				createdAt: "2026-08-15T00:00:00Z",
				lastUpdatedAt: "2026-08-15T00:05:00Z",
				ttlMs: null,
				result: { file: "report.pdf" },
			},
		});

		const state = await aggregateHandlers().get({ taskId: GATEWAY_TASK_ID });

		expect(state.status).toBe("completed");
		expect(state.taskId).toBe(GATEWAY_TASK_ID);
		expect(state.result).toEqual({ file: "report.pdf" });
	});

	it("proxies tasks/update input responses upstream", async () => {
		staticAuthSnapshot();
		const { taskHandlers } = serveTaskUpstream({});

		await aggregateHandlers().update({
			taskId: GATEWAY_TASK_ID,
			inputResponses: { approve: true },
		});

		expect(taskHandlers.update).toHaveBeenCalledWith({
			taskId: UPSTREAM_TASK_ID,
			inputResponses: { approve: true },
		});
	});

	it("proxies tasks/cancel upstream", async () => {
		staticAuthSnapshot();
		const { taskHandlers } = serveTaskUpstream({});

		await aggregateHandlers().cancel({ taskId: GATEWAY_TASK_ID });

		expect(taskHandlers.cancel).toHaveBeenCalledWith({
			taskId: UPSTREAM_TASK_ID,
		});
	});

	it("answers not found before any upstream traffic when the row is foreign or gone", async () => {
		store.readGenericTaskInputSnapshot.mockResolvedValue(null);
		const { exchanges } = serveTaskUpstream({});

		await expect(
			aggregateHandlers().get({ taskId: GATEWAY_TASK_ID }),
		).rejects.toMatchObject({ code: -32_602 });
		// No access check passed, so nothing may reach the upstream.
		expect(exchanges).toEqual([]);
	});

	it("answers not found when the owning tool row is gone", async () => {
		staticAuthSnapshot();
		const { exchanges } = serveTaskUpstream({});

		await expect(
			aggregateHandlers({ tools: [] }).get({ taskId: GATEWAY_TASK_ID }),
		).rejects.toMatchObject({ code: -32_602 });
		expect(exchanges).toEqual([]);
	});

	it("scopes the routing-row read to the polling subject", async () => {
		store.readGenericTaskInputSnapshot.mockResolvedValue(null);
		serveTaskUpstream({});

		await expect(
			aggregateHandlers({
				callerIdentity: {
					authType: "user",
					userId: "user_2",
					organizationId: "org_1",
				},
			}).get({ taskId: GATEWAY_TASK_ID }),
		).rejects.toMatchObject({ code: -32_602 });
		expect(store.readGenericTaskInputSnapshot).toHaveBeenCalledWith(
			ENV,
			GATEWAY_TASK_ID,
			"org_1",
			{ preferReplica: true, subjectUserId: "user_2" },
		);
	});
});

describe("task id namespace", () => {
	it("routes upstream- ids", () => {
		expect(isUpstreamTaskId(GATEWAY_TASK_ID)).toBe(true);
		expect(isUpstreamTaskId("generic-1")).toBe(false);
	});

	it("marks an upstream-MCP surface task-capable", () => {
		expect(
			hasAggregateTaskCapableTool([{ config: { transport: "mcp" } }]),
		).toBe(true);
	});
});
